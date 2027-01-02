import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import type { GroupHeading, SectionEntry } from "./sidebarGroups.ts";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { collapseKey, toggledCollapse } from "./sidebarGroups.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Router from "effect/ui/Router";
import * as Predicate from "effect/Predicate";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { pickSnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import {
  activeOrderKeyAt,
  pinOrderKeyBetween,
  planPinnedReorder,
} from "@t3tools/client-runtime/state/thread-sort";
import { planThreadUndo } from "@t3tools/client-runtime/state/thread-undo";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { rememberSearchQuery } from "@t3tools/client-runtime/search-query-history";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { threadGroupName } from "@t3tools/client-runtime/state/thread-groups";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

import { messagesFor } from "../../i18n/messages.ts";
import { isThreadActiveStatus, sameProjectRef, sameThreadRef } from "../../model.ts";
import {
  keybindingsOf,
  shortcutLabelForCommand,
  threadJumpIndexFromCommand,
} from "../../lib/keybindings.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ComposerApi from "../../services/ComposerApi.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import type { StoredDraft } from "../../domain/composer/composerSchemas.ts";
import { Toast } from "../../ui/index.ts";
import {
  deriveSidebar,
  projectOf,
  type ScratchRoots,
  sectionOfThread,
  type SidebarDerived,
  threadOf,
} from "./sidebarDerive.ts";
import { lockedMessageOrder } from "./messageOrder.ts";
import { SidebarDef } from "./sidebarDef.ts";
import { copyReferenceItem } from "./paletteLogic.ts";
import { CopyReference } from "../../lib/copyReference.ts";
import {
  activeSortKeyOf,
  canSnoozeNow,
  includesProject,
  includesThread,
  inferProjectTitleFromPath,
  inProjectScope,
  hasActiveSnooze,
  isSnoozedNow,
  isUnreadThread,
  moveId,
  resolveAdjacentThread,
  resolveSettleAdvanceTarget,
  type SidebarProject,
  type SidebarSection,
  joinableThreadGroups,
  type SidebarThread,
  sidebarThreadOf,
  threadActivityTimestamp,
  wokeAtUnseen,
} from "./sidebarLogic.ts";
import {
  openSwitcher,
  recentThreadList,
  type SwitcherEvent,
  tapTarget,
  updateSwitcher,
} from "./recentThreadSwitcher.ts";
import {
  buildBulkMenuItems,
  buildDraftMenuItems,
  buildGroupHeadingMenuItems,
  buildProjectMenuItems,
  buildSidebarThreadMenuItems,
  currentSnoozePresets,
  findMenuItem,
  type SidebarMenuItem,
} from "./sidebarMenus.ts";
import { reorderedProjectOrder, UpdateUiState } from "../../lib/appsWebUiState.ts";
import {
  environmentScopeKeys,
  folderExpanded,
  scopeKeysOf,
  scopeRefsOf,
} from "./appsWebSidebar.ts";
import { findForMessageMatch } from "./messageFind.ts";
import {
  makeOperationRunner,
  type OperationError,
  operationErrorText,
} from "./sidebarOperations.ts";
import {
  draftIdOfComposerKey,
  readDraftSession,
  removeDraftSession,
  restoreDraftSession,
} from "./draftSessions.ts";
import { RenameInput } from "./SidebarRows.ts";
import { AppRoute } from "../../routes.ts";
import {
  listedDrafts,
  sidebarTreeRows,
  focusTarget,
  ProjectScopeTriggerRef,
  shelfKeyOf,
  SearchInputRef,
  ThreadRowRef,
  TreeButtonRef,
  treeMove,
} from "./sidebarTree.ts";
import {
  clampWidth,
  StoredSearchHistory,
  StoredSettledShelf,
  StoredSidebarWidth,
  StoredSnoozedShelf,
  StoredCollapsedGroups,
  StoredWorkingShelf,
  minWidthOf,
  searchHistoryFile,
  searchQueriesOf,
  storedWidthOf,
} from "./sidebarStored.ts";
import {
  EMPTY_OLDER_SETTLED,
  SETTLED_INITIAL_COUNT,
  SETTLED_PAGE_COUNT,
  SidebarEvents,
  type SidebarMenu,
  SidebarMessage,
  type SidebarModel,
  SidebarOperation,
  type SidebarProps,
  DiscardedDraft,
  type UndoStep,
  UnsentDraft,
} from "./sidebarSchema.ts";
import { clearPendingKeys } from "../composer/pendingKeys.ts";

// The sidebar's update, as update functions over its definition: each handler in `Sidebar.ts`
// runs one with `$.combine`, and a function that does two things combines two.

export class RunSidebarOperations extends Command.Service<RunSidebarOperations>()(
  "sidebar/RunSidebarOperations",
  {
    args: { operations: Schema.Array(SidebarOperation) },
    success: Schema.Union([SidebarMessage, Component.Noop]),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const run = yield* makeOperationRunner;
      return ({ operations }) =>
        Effect.forEach(operations, run, { discard: true }).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              SidebarMessage.FailedSidebarOperation({ message: operationErrorText(error) }),
          }),
        );
    }),
  );
}

const isGroupConflict = (error: OperationError) =>
  operationErrorText(error).includes("The thread group changed.");

/** The server's own words, without the operation's "Some threads could not be updated" lead. */
const failureDetail = (error: OperationError) =>
  error._tag === "SidebarRequestError" && Predicate.hasProperty(error.cause, "message")
    ? String(error.cause.message)
    : operationErrorText(error);

/**
 * apps/web's useSetThreadGroups: each thread moves on its own environment, and the reply names
 * the threads that failed so the group dialog can stay open for them.
 */
export class SaveThreadGroups extends Command.Service<SaveThreadGroups>()(
  "sidebar/SaveThreadGroups",
  {
    args: { operations: Schema.Array(SidebarOperation) },
    success: SidebarMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const run = yield* makeOperationRunner;
      return ({ operations }) =>
        Effect.gen(function* () {
          const changes: Array<SidebarOperation & { readonly _tag: "SetThreadGroup" }> = [];
          for (const operation of operations) {
            if (operation._tag === "SetThreadGroup") changes.push(operation);
            else if (operation._tag === "JoinNewThreadGroup") {
              // One id for every machine: a group is joined across environments by id.
              const group = {
                id: yield* Effect.sync(() => SecureRandom.uuidV4Unsafe()),
                name: operation.name,
              };
              for (const { thread, expectedGroup } of operation.threads) {
                changes.push(SidebarOperation.SetThreadGroup({ thread, group, expectedGroup }));
              }
            }
          }
          const failures = yield* Effect.forEach(
            changes,
            (change) =>
              Effect.map(Effect.result(run(change)), (result) =>
                Result.isFailure(result) ? [{ thread: change.thread, error: result.failure }] : [],
              ),
            { concurrency: "unbounded" },
          ).pipe(Effect.map((outcomes) => outcomes.flat()));
          // apps/web names a move made in another client and the first other failure together.
          const conflict = failures.find(({ error }) => isGroupConflict(error));
          const other = failures.find(({ error }) => !isGroupConflict(error));
          return SidebarMessage.SavedGroupDialog({
            failed: failures.map(({ thread }) => thread),
            message:
              conflict !== undefined && other !== undefined
                ? `${operationErrorText(conflict.error)} ${failureDetail(other.error)}`
                : failures[0] === undefined
                  ? null
                  : operationErrorText(failures[0].error),
          });
        });
    }),
  );
}

const hasContent = (draft: StoredDraft) =>
  draft.text.trim().length > 0 || draft.attachments.length > 0;

/** apps/web's discardComposerDraft: clears the draft and its session, keeping both for undo. */
export class DiscardDraft extends Command.Service<DiscardDraft>()("sidebar/DiscardDraft", {
  args: { row: UnsentDraft },
  success: Schema.Union([SidebarMessage, Component.Noop]),
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      return ({ row }) =>
        Effect.gen(function* () {
          // apps/web: a discarded draft's pasted keys go with it, and no undo brings them back.
          clearPendingKeys(registry, row.key);
          const draftId = draftIdOfComposerKey(row.key);
          const draft = Option.getOrNull(yield* composer.loadDraft(row.key));
          const session = draftId === null ? null : yield* readDraftSession(draftId);
          yield* composer.saveDraft(row.key, { text: "", attachments: [] });
          if (draftId !== null) yield* removeDraftSession(draftId);
          return draft === null && session === null
            ? Component.noop
            : SidebarMessage.DiscardedDraft({ discarded: { row, draft, session } });
        });
    }),
  );
}

/** Undo of discarded drafts; a draft written to since keeps its new content, as in apps/web. */
export class RestoreDrafts extends Command.Service<RestoreDrafts>()("sidebar/RestoreDrafts", {
  args: { drafts: Schema.Array(DiscardedDraft) },
  success: SidebarMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const composer = yield* ComposerApi.ComposerApi;
      return ({ drafts }) =>
        Effect.gen(function* () {
          const rows: Array<UnsentDraft> = [];
          const refused: Array<DiscardedDraft> = [];
          for (const discarded of drafts) {
            const { row, draft, session } = discarded;
            const current = Option.getOrNull(yield* composer.loadDraft(row.key));
            if (current !== null && hasContent(current)) {
              refused.push(discarded);
              continue;
            }
            if (draft !== null) yield* composer.saveDraft(row.key, draft);
            const draftId = draftIdOfComposerKey(row.key);
            if (draftId !== null && session !== null) {
              yield* restoreDraftSession(draftId, session);
            }
            rows.push(row);
          }
          return SidebarMessage.RestoredDrafts({ rows, refused });
        });
    }),
  );
}

export class CreateGuestShare extends Command.Service<CreateGuestShare>()(
  "sidebar/CreateGuestShare",
  { args: { thread: ScopedThreadRef }, success: SidebarMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        EnvironmentServices.EnvironmentServiceSet | EnvironmentServices.EnvironmentServices
      >();
      // The thread's own environment mints the link, as only it serves the thread to guests.
      return ({ thread }) =>
        Effect.flatMap(SidebarApi.SidebarApi, (api) => api.createGuestShare(thread.threadId)).pipe(
          Effect.provide(EnvironmentServices.environmentLayer(thread.environmentId)),
          Effect.provideContext(context),
          Effect.match({
            onSuccess: (link) =>
              SidebarMessage.SucceededCreateGuestShare({
                thread,
                shareId: link.shareId,
                url: link.url,
                expiresAt: link.expiresAt,
              }),
            onFailure: (error) =>
              SidebarMessage.FailedCreateGuestShare({
                thread,
                message: SidebarApi.sidebarErrorText(error),
              }),
          }),
        );
    }),
  );
}

const SETTLED_PAGE_LIMIT = 25;

export class LoadOlderSettled extends Command.Service<LoadOlderSettled>()(
  "sidebar/LoadOlderSettled",
  {
    args: {
      environmentId: EnvironmentId,
      generation: Schema.Number,
      settledAt: Schema.String,
      threadId: Schema.optional(ThreadId),
      projectIds: Schema.Array(ProjectId),
      /** Delegating environments whose tasks the page lists too, as its shell counted them. */
      delegatedFrom: Schema.optional(Schema.Array(EnvironmentId)),
    },
    success: SidebarMessage,
    // Environments page side by side; the model reads one page per environment at a time.
    mode: "concurrent",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        EnvironmentServices.EnvironmentServiceSet | EnvironmentServices.EnvironmentServices
      >();
      return ({ environmentId, generation, settledAt, threadId, projectIds, delegatedFrom }) =>
        Effect.flatMap(SidebarApi.SidebarApi, (api) =>
          api.loadOlderSettled({
            before: { settledAt, threadId },
            projectIds,
            ...(delegatedFrom === undefined ? {} : { delegatedFrom }),
            limit: SETTLED_PAGE_LIMIT,
          }),
        ).pipe(
          Effect.provide(EnvironmentServices.environmentLayer(environmentId)),
          Effect.provideContext(context),
          Effect.match({
            onSuccess: (page) =>
              SidebarMessage.SucceededLoadOlderSettled({
                environmentId,
                generation,
                threads: page.threads.map(sidebarThreadOf),
                remaining: page.remaining,
              }),
            onFailure: (error) =>
              SidebarMessage.FailedLoadOlderSettled({
                environmentId,
                generation,
                message: SidebarApi.sidebarErrorText(error),
              }),
          }),
        );
    }),
  );
}

export interface Ctx {
  readonly props: SidebarProps;
  readonly model: SidebarModel;
  readonly derived: SidebarDerived;
  readonly m: M;
  /** Environments whose server offers links, which a thread can continue over. */
  readonly linkEnvironments: ReadonlyArray<string>;
  /** The machines with Labs → Thread groups on, whose threads the group actions offer. */
  readonly threadGroupEnvironments: ReadonlyArray<string>;
  readonly shortcutLabel: (command: KeybindingCommand) => string | null;
}

/** Props as the sidebar reads them: an explicit prop wins over the client setting. */
export function effectiveProps(props: SidebarProps, model: SidebarModel): SidebarProps {
  return {
    ...props,
    workingShelf: props.workingShelf ?? model.settings.workingShelf,
    projectFolders: props.projectFolders ?? model.settings.projectFolders,
    confirmThreadDelete: props.confirmThreadDelete ?? model.settings.confirmThreadDelete,
    confirmThreadArchive: props.confirmThreadArchive ?? model.settings.confirmThreadArchive,
    confirmThreadUnpin: props.confirmThreadUnpin ?? model.settings.confirmThreadUnpin,
  };
}

type MessageSearch = ReadonlyArray<{
  readonly result: AsyncResult.AsyncResult<SidebarApi.ThreadSearchResults, SidebarApi.SidebarError>;
}>;

/**
 * The machines' answers for the search as typed now, merged: what fast machines returned shows
 * without waiting for a slow one (apps/web's useThreadSearch). A result kept while new args load
 * is stale and left out.
 */
export const answered = (results: MessageSearch): SidebarApi.ThreadSearchResults | null => {
  const fresh = results.flatMap(({ result }) =>
    AsyncResult.isSuccess(result) && !result.waiting ? [result.value] : [],
  );
  return fresh.length === 0
    ? null
    : {
        matches: fresh.flatMap((answer) => answer.matches),
        threads: fresh.flatMap((answer) => answer.threads),
      };
};

/** One machine's search, or several machines', which wait longer before they ask. */
export const messageSearchOf = (queries: {
  readonly messageSearch: MessageSearch;
  readonly messageSearchAcross: MessageSearch;
}): MessageSearch =>
  queries.messageSearchAcross.length === 0 ? queries.messageSearch : queries.messageSearchAcross;

/** Some machine is still answering the search. */
export const messageSearchWaiting = (results: MessageSearch) =>
  results.some(({ result }) => AsyncResult.isWaiting(result) || AsyncResult.isInitial(result));

/** No machine could run the search, so an empty result is not "no matches". */
export const messageSearchFailed = (results: MessageSearch) =>
  results.length > 0 && results.every(({ result }) => AsyncResult.isFailure(result));

/** The sidebar's reads and query, from `$` in update or `h` in view. */
interface Inputs {
  readonly reads: {
    readonly i18n: { readonly locale: string };
    readonly now: string;
    readonly settledExpanded: boolean;
    readonly snoozedExpanded: boolean;
    readonly workingExpanded: boolean;
    readonly collapsedGroups?: ReadonlyArray<string> | undefined;
  };
  readonly queries: {
    readonly config: Parameters<typeof keybindingsOf>[0];
    readonly messageSearch: MessageSearch;
    readonly messageSearchAcross: MessageSearch;
    readonly configs: ReadonlyArray<{
      readonly args: { readonly environmentId: string };
      readonly result: AsyncResult.AsyncResult<
        Pick<ServerConfig, "environment" | "settings" | "scratchWorkspaceRoot" | "providers">,
        unknown
      >;
    }>;
  };
}

/** Each machine's scratch folder from its config; the home machine's while its config loads. */
function scratchRootsOf(
  props: SidebarProps,
  model: SidebarModel,
  configs: Inputs["queries"]["configs"],
): ScratchRoots {
  const roots = new Map<string, string | null>();
  const home = props.homeEnvironmentId ?? props.primaryEnvironmentId;
  if (home !== null) roots.set(home, model.environment.scratchWorkspaceRoot);
  for (const { args, result } of configs) {
    if (AsyncResult.isSuccess(result)) {
      roots.set(args.environmentId, result.value.scratchWorkspaceRoot ?? null);
    }
  }
  return roots;
}

export const ctxOf = (rawProps: SidebarProps, model: SidebarModel, inputs: Inputs): Ctx => {
  const props = effectiveProps(rawProps, model);
  return {
    props,
    model,
    derived: deriveSidebar(
      props,
      model,
      answered(messageSearchOf(inputs.queries)),
      inputs.reads.now,
      inputs.reads,
      scratchRootsOf(props, model, inputs.queries.configs),
    ),
    m: messagesFor(inputs.reads.i18n.locale),
    threadGroupEnvironments: inputs.queries.configs.flatMap(({ args, result }) =>
      AsyncResult.isSuccess(result) && result.value.settings.threadGroupsEnabled === true
        ? [args.environmentId]
        : [],
    ),
    linkEnvironments: inputs.queries.configs.flatMap(({ args, result }) =>
      AsyncResult.isSuccess(result) && offersLinkedEnvironments(result.value)
        ? [args.environmentId]
        : [],
    ),
    shortcutLabel: (command) =>
      shortcutLabelForCommand(command, { keybindings: keybindingsOf(inputs.queries.config) }),
  };
};

/** The context of an update's `$`. */
export const ctxFor = (
  $: Inputs & { readonly props: SidebarProps; readonly model: SidebarModel },
) => ctxOf($.props, $.model, $);

/** A thread in the scratch project that has its own folder can become a project. */
/**
 * apps/web's folder drop: the project a lone dragged thread moves to when dropped on a folder, as
 * "Move to project…" allows it; null when the folder is its own or the move can't start.
 */
export function folderMoveProject(
  model: Pick<SidebarModel, "dragging" | "workspaceMoveEnvironments">,
  derived: SidebarDerived,
  folder: SidebarProject,
): ProjectId | null {
  const thread = model.dragging === null ? undefined : threadOf(derived, model.dragging.thread);
  if (
    thread === undefined ||
    thread.handoffActive === true ||
    isThreadActiveStatus(thread.status) ||
    !model.workspaceMoveEnvironments.includes(thread.ref.environmentId) ||
    folder.archived === true ||
    folder.ref.environmentId !== thread.ref.environmentId ||
    folder.id === thread.projectId ||
    sameProjectRef(folder.ref, thread.groupProject)
  ) {
    return null;
  }
  return folder.id;
}

export const draggedOverProjectFolder = (project: ScopedProjectRef) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const folder = projectOf(ctx.derived, project);
    const over =
      (folder !== undefined && folderMoveProject($.model, ctx.derived, folder) !== null) ||
      projectDropTarget($.model, ctx.derived.folders, project) !== null
        ? projectKey(project)
        : null;
    return ($.model.threadMoveOver ?? null) === over ? $ : $.evolve({ threadMoveOver: over });
  });

/** apps/web's folder sections: a project moves only among the pinned, or among the rest. */
const folderSection = (project: Pick<SidebarProject, "archived" | "pinned">) =>
  project.archived === true ? "archived" : project.pinned === true ? "pinned" : "open";

/** The folder a dragged project would move to, when the manual order lets it. */
export function projectDropTarget(
  model: { readonly projectDrag?: string | null | undefined },
  folders: ReadonlyArray<{ readonly project: SidebarProject }> | null,
  target: ScopedProjectRef,
): number | null {
  const dragged = model.projectDrag ?? null;
  if (dragged === null || folders === null) return null;
  const from = folders.findIndex((folder) => projectKey(folder.project.ref) === dragged);
  const to = folders.findIndex((folder) => sameProjectRef(folder.project.ref, target));
  const source = folders[from]?.project;
  const destination = folders[to]?.project;
  return from === to ||
    source === undefined ||
    destination === undefined ||
    folderSection(source) !== folderSection(destination)
    ? null
    : to;
}

export const droppedProjectOnFolder = (target: ScopedProjectRef) =>
  SidebarDef.update(($) => {
    const { folders, orderedProjects } = ctxFor($).derived;
    const cleared = $.evolve({ projectDrag: null, threadMoveOver: null });
    if (projectDropTarget($.model, folders, target) === null) return cleared;
    // As apps/web, every project group keeps its place, shown as a folder or not.
    const from = orderedProjects.findIndex(
      (project) => projectKey(project.ref) === $.model.projectDrag,
    );
    const to = orderedProjects.findIndex((project) => sameProjectRef(project.ref, target));
    const projectOrder = reorderedProjectOrder(
      $.model.projectOrder,
      orderedProjects.map((project) => project.layoutKeys?.order ?? []),
      from,
      to,
    );
    return cleared
      .evolve({ projectOrder })
      .run(UpdateUiState.make({ change: { _tag: "SetProjectOrder", order: projectOrder } }));
  });

export const leftProjectFolder = (project: ScopedProjectRef) =>
  SidebarDef.update(($) =>
    $.model.threadMoveOver === projectKey(project) ? $.evolve({ threadMoveOver: null }) : $,
  );

export const droppedOnProjectFolder = (project: ScopedProjectRef, dragged: ScopedThreadRef) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const folder = projectOf(ctx.derived, project);
    const projectId =
      folder === undefined
        ? null
        : folderMoveProject(
            { ...$.model, dragging: { thread: dragged, section: "active" } },
            ctx.derived,
            folder,
          );
    const cleared = $.evolve({ dragging: null, threadMoveOver: null });
    return projectId === null
      ? cleared
      : cleared.emit(SidebarEvents.RequestedMoveThreadWorkspace({ thread: dragged, projectId }));
  });

export function canTurnIntoProject(ctx: Ctx, thread: SidebarThread): boolean {
  const root = ctx.model.environment.scratchWorkspaceRoot;
  if (!ctx.model.environment.canTurnIntoProject || !thread.worktreePath || root === null) {
    return false;
  }
  const project = projectOf(ctx.derived, thread.groupProject);
  const normalize = (path: string) => path.replace(/[\\/]+$/, "");
  return project !== undefined && normalize(project.workspaceRoot) === normalize(root);
}

/** The Command that runs `operations`, or none for an empty list. */
const operationsRun = (operations: ReadonlyArray<SidebarOperation>) =>
  operations.length === 0 ? [] : [RunSidebarOperations.make({ operations })];

const groupSaveRun = (operations: ReadonlyArray<SidebarOperation>) => [
  SaveThreadGroups.make({ operations }),
];

const silent = () => Component.noop;

const focusRename = () => [
  HtmlCommand.focus(RenameInput, silent),
  HtmlCommand.select(RenameInput, silent),
];

function undoInput(thread: SidebarThread, now: string) {
  return {
    pinnedAt: thread.pinned === true ? (thread.updatedAt ?? "pinned") : null,
    pinOrderKey: thread.pinOrderKey ?? null,
    activeOrderKey: thread.activeOrderKey ?? null,
    unsettledAt: thread.unsettledAt ?? null,
    snoozedUntil: isSnoozedNow(thread, now) ? (thread.snoozedUntil ?? null) : null,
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

/** apps/web: a selected thread can lose its row, as in a collapsed group. Bulk actions leave it alone. */
const listedSelection = (ctx: Ctx) =>
  ctx.model.selection.filter((ref) => includesThread(ctx.derived.visibleThreads, ref));

function threadsOf(ctx: Ctx, refs: ReadonlyArray<ScopedThreadRef>): ReadonlyArray<SidebarThread> {
  return refs.flatMap((ref) => {
    const thread = threadOf(ctx.derived, ref);
    return thread ? [thread] : [];
  });
}

/**
 * apps/web: only a finished run can be marked unread; the server marks against its completion,
 * and a scheduled check that said nothing never reads as unread.
 */
const canMarkUnread = (thread: SidebarThread) =>
  thread.latestRunCompletedAt != null &&
  !isThreadActiveStatus(thread.status) &&
  thread.latestRunQuiet !== true;

/**
 * Filters the list to `scope` and saves it. The settled tail starts over, as apps/web's does,
 * because its count and the older pages were for the last filter.
 */
export const scopedTo = (scope: ReadonlyArray<ScopedProjectRef>, toggled?: ScopedProjectRef) =>
  SidebarDef.update(($) => {
    const current = $.model.projectScope;
    const keys =
      toggled === undefined
        ? scopeKeysOf(scope, $.props.projects)
        : toggledScopeKeys($.model.projectScopeKeys, toggled, $.props.projects);
    if (
      scope.length === current.length &&
      scope.every((ref) => includesProject(current, ref)) &&
      keys.join("\n") === $.model.projectScopeKeys.join("\n")
    ) {
      return $.model;
    }
    return $.evolve({
      projectScope: scope,
      projectScopeKeys: keys,
      settledVisibleCount: SETTLED_INITIAL_COUNT,
      olderSettled: { ...EMPTY_OLDER_SETTLED, generation: $.model.olderSettled.generation + 1 },
    })
      .run(UpdateUiState.make({ change: { _tag: "SetProjectScopeKeys", keys } }))
      .emit(SidebarEvents.ChangedProjectScope({ keys }));
  });

/**
 * apps/web's toggle of one project in the filter: the saved keys with its key added or taken out,
 * so the keys of projects that are hidden or not loaded yet stay.
 */
const toggledScopeKeys = (
  keys: ReadonlyArray<string>,
  toggled: ScopedProjectRef,
  projects: ReadonlyArray<SidebarProject>,
): ReadonlyArray<string> => {
  const key = projects.find((project) => sameProjectRef(project.ref, toggled))?.layoutKeys?.project;
  if (key === undefined) return keys;
  return keys.includes(key) ? keys.filter((candidate) => candidate !== key) : [...keys, key];
};

/**
 * apps/web's environment filter change: the project filter drops the projects it hides, the
 * selection and search highlight clear, and both are saved together.
 */
export const environmentFilterChanged = (excluded: ReadonlyArray<EnvironmentId>) =>
  SidebarDef.update(($) => {
    const keys = environmentScopeKeys({
      keys: $.model.projectScopeKeys,
      projects: $.props.projects,
      environmentIds: ($.props.environmentFilter?.environments ?? []).map(
        (environment) => environment.environmentId,
      ),
      excluded: new Set(excluded),
    });
    return $.evolve({
      projectScopeKeys: keys,
      projectScope: scopeRefsOf(keys, $.props.projects).filter(
        (ref) => !excluded.includes(ref.environmentId),
      ),
      selection: [],
      selectionAnchor: null,
      searchHighlight: null,
      settledVisibleCount: SETTLED_INITIAL_COUNT,
      olderSettled: { ...EMPTY_OLDER_SETTLED, generation: $.model.olderSettled.generation + 1 },
    })
      .run(UpdateUiState.make({ change: { _tag: "SetEnvironmentFilter", excluded, keys } }))
      .emit(SidebarEvents.ChangedEnvironmentFilter({ excluded }))
      .emit(SidebarEvents.ChangedProjectScope({ keys }));
  });

/** Clearing unmounts the filter chip; a keyboard press hands focus to the filter trigger. */
export const clearedProjectScope = (keyboard: boolean) =>
  SidebarDef.update(($) =>
    keyboard
      ? $.combine(scopedTo([])).run(HtmlCommand.focus(ProjectScopeTriggerRef, silent))
      : $.combine(scopedTo([])),
  );

/**
 * apps/web's route reveal: history, the palette and links can open a thread the project filter
 * hides, so the filter adds the thread's project and the widened filter is saved. A thread of an
 * archived or missing project has no project to add, so every project shows.
 */
export const revealedSelectedThread = (ref: ScopedThreadRef) =>
  SidebarDef.update(($) => {
    const thread = $.props.threads.find((candidate) => sameThreadRef(candidate.ref, ref));
    if (thread === undefined || inProjectScope($.model.projectScope, thread.groupProject)) {
      return $.model;
    }
    const keys = toggledScopeKeys($.model.projectScopeKeys, thread.groupProject, $.props.projects);
    const widened =
      keys === $.model.projectScopeKeys
        ? scopedTo([])
        : scopedTo(scopeRefsOf(keys, $.props.projects), thread.groupProject);
    return $.combine(widened).evolve({ selection: [] });
  });

/** apps/web's project filter and closed folders, now that the project rows they name loaded. */
/** The rows the filter's apps/web keys name, now that the projects they name loaded. */
export const resolvedProjectScope = SidebarDef.update(($) => {
  const scope = scopeRefsOf($.model.projectScopeKeys, $.props.projects);
  const current = $.model.projectScope;
  return scope.length === current.length && scope.every((ref) => includesProject(current, ref))
    ? $.model
    : $.evolve({ projectScope: scope });
});

/** Opens or closes a project's folder, under every key apps/web keeps it by. */
export const toggledFolder = (ref: ScopedProjectRef) =>
  SidebarDef.update(($) => {
    const project = $.props.projects.find((candidate) => sameProjectRef(candidate.ref, ref));
    const ids = project?.layoutKeys?.expansion ?? [];
    if (project === undefined || ids.length === 0) return $.model;
    const expanded = !folderExpanded($.model.projectExpandedById, project);
    return $.evolve({
      projectExpandedById: (byId) => ({
        ...byId,
        ...Object.fromEntries(ids.map((id) => [id, expanded])),
      }),
    }).run(UpdateUiState.make({ change: { _tag: "SetProjectExpanded", ids, expanded } }));
  });

/** The projects grouped under a project row, itself included. */
const membersOf = (project: SidebarProject): ReadonlyArray<ScopedProjectRef> =>
  project.groupMembers ?? [project.ref];

const isSelected = (ctx: Ctx, ref: ScopedThreadRef) => sameThreadRef(ctx.props.selectedThread, ref);

type UndoNotice = NonNullable<SidebarModel["undo"]>;

/** The undo notice for `entries`; a live notice of the same action grows by them, as apps/web's does. */
function noticeWith(
  current: SidebarModel["undo"],
  summary: UndoNotice["action"],
  entries: UndoNotice["entries"],
): UndoNotice {
  const merged = current !== null && current.action === summary;
  return {
    token: (current?.token ?? 0) + 1,
    action: summary,
    claimsShortcut: true,
    count: (merged ? current.count : 0) + entries.length,
    entries: merged ? [...current.entries, ...entries] : entries,
  };
}

/**
 * The part of the notice whose action went through. apps/web shows a thread's undo once its
 * action succeeded; here that is once the shell shows the thread settled, snoozed, unpinned or
 * gone to the archive. A failed action never shows, and its timer never starts.
 */
export function shownUndo(
  undo: SidebarModel["undo"],
  threads: ReadonlyArray<SidebarThread>,
): UndoNotice | null {
  if (undo === null) return null;
  if (undo.action === "Discarded") return undo;
  const done = (ref: ScopedThreadRef) => {
    const thread = threads.find((candidate) => sameThreadRef(candidate.ref, ref));
    switch (undo.action) {
      case "Settled":
        return thread?.settled === true;
      case "Snoozed":
        return thread?.snoozedUntil != null;
      case "Unpinned":
        return thread !== undefined && thread.pinned !== true;
      case "Archived":
        return thread === undefined;
      case "Discarded":
        return false;
    }
  };
  const entries = undo.entries.filter((entry) => done(entry.thread));
  return entries.length === 0 ? null : { ...undo, count: entries.length, entries };
}

function undoOf(
  ctx: Ctx,
  action: "settle" | "snooze" | "unpin",
  threads: ReadonlyArray<SidebarThread>,
  summary: "Settled" | "Snoozed" | "Unpinned",
): UndoNotice {
  return noticeWith(
    ctx.model.undo,
    summary,
    threads.map((thread) => ({
      thread: thread.ref,
      steps: toUndoSteps(
        planThreadUndo(action, undoInput(thread, ctx.derived.now), { now: ctx.derived.now }),
      ),
    })),
  );
}

/** Archives `threads`, with an undo that brings them back and reopens the one that was open. */
const archiveNow = (ctx: Ctx, threads: ReadonlyArray<ScopedThreadRef>) => ({
  undo: noticeWith(
    ctx.model.undo,
    "Archived",
    threads.map((thread) => ({
      thread,
      steps: [
        { action: "unarchive" as const, ...(isSelected(ctx, thread) ? { reopen: true } : {}) },
      ],
    })),
  ),
  events: threads.map((thread) => SidebarEvents.RequestedArchiveThread({ thread })),
});

/** Settles threads, opening the next row when the open thread goes. */
export const settleThreads = (refs: ReadonlyArray<ScopedThreadRef>) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const threads = threadsOf(ctx, refs).filter((thread) => thread.settled !== true);
    if (threads.length === 0) return $.model;
    const leaving = threads.map((thread) => thread.ref);
    const remaining = ctx.derived.visibleThreads.filter(
      (ref) => !includesThread(leaving, ref) || isSelected(ctx, ref),
    );
    return $.evolve({
      undo: undoOf(ctx, "settle", threads, "Settled"),
      selection: [],
      menu: null,
    }).emit(
      ...threads.map((thread) =>
        SidebarEvents.RequestedSettleThread({
          thread: thread.ref,
          nextThread: isSelected(ctx, thread.ref)
            ? resolveSettleAdvanceTarget(remaining, thread.ref)
            : undefined,
        }),
      ),
    );
  });

/** apps/web's Woke button: the thread counts as seen as of its wake, so the status goes. */
export const dismissWoke = (ref: ScopedThreadRef) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const thread = threadOf(ctx.derived, ref);
    const wokeAt = thread === undefined ? null : wokeAtUnseen(thread, ctx.derived.now);
    return wokeAt === null
      ? $.model
      : $.run(...operationsRun([SidebarOperation.VisitThread({ thread: ref, visitedAt: wokeAt })]));
  });

const unsettleThreads = (refs: ReadonlyArray<ScopedThreadRef>) =>
  SidebarDef.update(($) =>
    $.evolve({ menu: null }).emit(
      ...refs.map((thread) => SidebarEvents.RequestedUnsettleThread({ thread })),
    ),
  );

const snoozeThreadsUntil = (refs: ReadonlyArray<ScopedThreadRef>, snoozedUntil: string) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const threads = threadsOf(ctx, refs).filter((thread) => canSnoozeNow(thread, ctx.derived.now));
    if (threads.length === 0) return $.evolve({ menu: null });
    const parking = threads.map((thread) => thread.ref);
    const open = parking.find((ref) => isSelected(ctx, ref));
    const step = $.evolve({
      undo: undoOf(ctx, "snooze", threads, "Snoozed"),
      selection: [],
      menu: null,
    }).run(
      ...operationsRun(
        threads.map((thread) => SidebarOperation.SnoozeUntil({ thread: thread.ref, snoozedUntil })),
      ),
    );
    // apps/web's snooze of the open thread moves on to the next one.
    return open === undefined
      ? step
      : step.emit(
          SidebarEvents.ParkedOpenThread({
            from: open,
            next: forwardFrom(ctx, open, true, parking),
          }),
        );
  });

export const snoozeDefault = (ref: ScopedThreadRef) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const thread = threadOf(ctx.derived, ref);
    return $.evolve(thread ? { undo: undoOf(ctx, "snooze", [thread], "Snoozed") } : {}).emit(
      SidebarEvents.RequestedSnoozeThread({ thread: ref }),
    );
  });

const unpinNow = (refs: ReadonlyArray<ScopedThreadRef>) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const threads = threadsOf(ctx, refs).filter((thread) => thread.pinned === true);
    if (threads.length === 0) return $.evolve({ menu: null, confirm: null });
    return $.evolve({
      undo: undoOf(ctx, "unpin", threads, "Unpinned"),
      selection: [],
      menu: null,
      confirm: null,
    }).emit(
      ...threads.map((thread) =>
        SidebarEvents.RequestedTogglePinThread({ thread: thread.ref, pinned: false }),
      ),
    );
  });

/** Unpins at once, or asks first when the confirm-unpin setting is on, as apps/web. */
const unpinThreads = (refs: ReadonlyArray<ScopedThreadRef>) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const threads = threadsOf(ctx, refs).filter((thread) => thread.pinned === true);
    if (threads.length === 0 || ctx.props.confirmThreadUnpin !== true) {
      return $.combine(unpinNow(refs));
    }
    return $.evolve({
      menu: null,
      confirm: {
        kind: "unpin-threads",
        threads: threads.map((thread) => thread.ref),
        title: threads[0]!.title,
      },
    });
  });

export const togglePin = (thread: ScopedThreadRef, pinned: boolean) =>
  pinned
    ? SidebarDef.update(($) =>
        $.emit(SidebarEvents.RequestedTogglePinThread({ thread, pinned: true })),
      )
    : unpinThreads([thread]);

const deleteThreads = (refs: ReadonlyArray<ScopedThreadRef>) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const threads = threadsOf(ctx, refs);
    if (threads.length === 0) return $.evolve({ menu: null });
    if (ctx.props.confirmThreadDelete === false) {
      return $.evolve({ menu: null, selection: [] }).emit(
        SidebarEvents.RequestedDeleteThreads({ threads: threads.map((thread) => thread.ref) }),
      );
    }
    return $.evolve({
      menu: null,
      confirm: {
        kind: "delete-threads",
        threads: threads.map((thread) => thread.ref),
        title: threads[0]!.title,
      },
    });
  });

export const runUndo = SidebarDef.update(($) => {
  const undo = shownUndo($.model.undo, $.props.threads);
  if (undo === null) return $.model;
  if (undo.action === "Discarded") {
    return $.evolve({ undo: null }).run(RestoreDrafts.make({ drafts: undo.drafts ?? [] }));
  }
  const events: SidebarEvents[] = [];
  const operations: SidebarOperation[] = [];
  const now = ctxFor($).derived.now;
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
        case "unarchive":
          events.push(
            SidebarEvents.RequestedUnarchiveThread({
              thread: entry.thread,
              ...(step.reopen === true ? { reopen: true } : {}),
            }),
          );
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
          // apps/web's restoreSnooze: a wake time that passed leaves the thread due. Undoing a
          // snooze then wakes it; after any other undo, the action already cleared the snooze.
          if (step.snoozedUntil && Date.parse(step.snoozedUntil) <= Date.parse(now)) {
            if (step === entry.steps[0]) {
              events.push(SidebarEvents.RequestedUnsnoozeThread({ thread: entry.thread }));
            }
          } else if (step.snoozedUntil) {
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
  return $.evolve({ undo: null })
    .emit(...events)
    .run(...operationsRun(operations));
});

const SIDEBAR_SECTIONS = ["pinned", "active", "working", "snoozed", "settled"] as const;

export const startRename = (ref: ScopedThreadRef) =>
  SidebarDef.update(($) => {
    const { derived } = ctxFor($);
    const thread = threadOf(derived, ref);
    if (!thread) return $.model;
    const section = SIDEBAR_SECTIONS.find((name) =>
      derived.partition[name].some((row) => sameThreadRef(row.ref, ref)),
    );
    return $.evolve({
      renaming: {
        target: "thread",
        thread: ref,
        title: thread.title,
        ...(section === undefined ? {} : { section }),
      },
      menu: null,
    }).run(...focusRename());
  });

export const commitRename = SidebarDef.update(($) => {
  const renaming = $.model.renaming;
  if (renaming === null) return $.model;
  const ctx = ctxFor($);
  const title = renaming.title.trim();
  if (title.length === 0) {
    return $.evolve({ renaming: null, error: ctx.m(msg("Thread title cannot be empty")) });
  }
  const current = threadOf(ctx.derived, renaming.thread)?.title;
  return $.evolve({ renaming: null }).run(
    ...operationsRun(
      current === title ? [] : [SidebarOperation.RenameThread({ thread: renaming.thread, title })],
    ),
  );
});

/** Opens `thread`; a row listed for a message match opens find on it, as the palette does. */
export const selectedThreadEvent = (ctx: Ctx, thread: ScopedThreadRef) => {
  const lead = ctx.derived.leadMatch;
  const match = !ctx.derived.searching
    ? undefined
    : lead !== null && sameThreadRef(lead.thread.ref, thread)
      ? lead
      : ctx.derived.messageResults.find((result) => sameThreadRef(result.thread.ref, thread));
  return SidebarEvents.SelectedThread({
    thread,
    ...(match === undefined ? {} : { find: findForMessageMatch(match, ctx.model.search.trim()) }),
  });
};

export const clickedThread = (input: {
  readonly thread: ScopedThreadRef;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
}) =>
  SidebarDef.update(($) => {
    const { thread } = input;
    if (input.meta || input.ctrl) {
      const selected = $.model.selection;
      const deselected = includesThread(selected, thread);
      const selection = deselected
        ? selected.filter((ref) => !sameThreadRef(ref, thread))
        : [...selected, thread];
      // apps/web: a thread Cmd-click deselected stops anchoring a Shift-click range.
      const anchor = $.model.selectionAnchor;
      const selectionAnchor = !deselected
        ? thread
        : anchor !== null && sameThreadRef(anchor, thread)
          ? null
          : anchor;
      return $.evolve({ selection, selectionAnchor, menu: null });
    }
    if (input.shift) {
      const visible = ctxFor($).derived.visibleThreads;
      const anchor = $.model.selectionAnchor ?? $.props.selectedThread;
      const from = anchor === null ? -1 : visible.findIndex((ref) => sameThreadRef(ref, anchor));
      const to = visible.findIndex((ref) => sameThreadRef(ref, thread));
      if (from === -1 || to === -1) {
        return $.evolve({ selection: [thread], selectionAnchor: thread });
      }
      const [start, end] = from < to ? [from, to] : [to, from];
      return $.evolve({ selection: visible.slice(start, end + 1), menu: null });
    }
    const renaming = $.model.renaming;
    if (renaming?.target === "thread" && sameThreadRef(renaming.thread, thread)) return $.model;
    const ctx = ctxFor($);
    // apps/web: the open thread's row gives focus back to the thread, as entering it would.
    const reentered =
      !ctx.derived.searching &&
      $.props.selectedThread !== null &&
      sameThreadRef($.props.selectedThread, thread);
    const event = selectedThreadEvent(ctx, thread);
    return $.combine(rememberSearch)
      .evolve({
        selection: [],
        selectionAnchor: thread,
        menu: null,
        reentryRename: reentered ? thread : null,
      })
      .emit(
        reentered
          ? SidebarEvents.SelectedThread({
              thread,
              ...(event.find === undefined ? {} : { find: event.find }),
              reentered: true,
            })
          : event,
      );
  });

/** The menu a right click on `thread` opens: the selection's, when the row is part of it. */
export function threadMenuOf(
  selection: ReadonlyArray<ScopedThreadRef>,
  thread: ScopedThreadRef,
  x: number,
  y: number,
): SidebarMenu {
  return selection.length > 1 && includesThread(selection, thread)
    ? { target: "bulk", thread, x, y, submenu: null }
    : { target: "thread", thread, x, y, submenu: null };
}

export const openThreadMenu = (menu: SidebarMenu) =>
  SidebarDef.update(($) =>
    menu.target === "bulk" ? $.evolve({ menu }) : $.evolve({ selection: [], renaming: null, menu }),
  );

/** The project an unsent new-thread draft is for: its session's pick, else its `new:` key. */
export const unsentDraftProjectKey = (draft: UnsentDraft) =>
  draft.projectKey ?? (draft.key.startsWith("new:") ? draft.key.slice("new:".length) : undefined);

/** An unsent draft by its key, with the project it starts in. */
function draftOf(ctx: Ctx, key: string) {
  const draft = ctx.model.drafts.find((candidate) => candidate.key === key);
  if (draft === undefined) return undefined;
  const ofProject = unsentDraftProjectKey(draft);
  return {
    draft,
    project: ofProject === undefined ? undefined : ctx.derived.projectByKey.get(ofProject),
  };
}

/** Clears an unsent draft and takes its row away at once; the undo notice follows the clear. */
export const discardDraft = (key: string) =>
  SidebarDef.update(($) => {
    const row = $.model.drafts.find((draft) => draft.key === key);
    return $.evolve({ drafts: (drafts) => drafts.filter((draft) => draft.key !== key) }).run(
      ...(row === undefined
        ? operationsRun([SidebarOperation.DiscardDraft({ key })])
        : [DiscardDraft.make({ row })]),
    );
  });

/** apps/web groups discards like thread actions: a live "Discarded" notice grows by one. */
const discardedUndo = (current: SidebarModel["undo"], discarded: ReadonlyArray<DiscardedDraft>) => {
  const drafts = [...(current?.action === "Discarded" ? (current.drafts ?? []) : []), ...discarded];
  return {
    token: (current?.token ?? 0) + 1,
    action: "Discarded" as const,
    claimsShortcut: true,
    count: drafts.length,
    entries: [],
    drafts,
  };
};

export const discardedDraft = (discarded: DiscardedDraft) =>
  SidebarDef.update(($) => $.evolve({ undo: discardedUndo($.model.undo, [discarded]) }));

export const restoredDrafts = (
  rows: ReadonlyArray<UnsentDraft>,
  refused: ReadonlyArray<DiscardedDraft>,
) =>
  SidebarDef.update(($) => {
    const drafts = (drafts: ReadonlyArray<UnsentDraft>) => [
      ...rows,
      ...drafts.filter((draft) => !rows.some((row) => row.key === draft.key)),
    ];
    if (refused.length === 0) return $.evolve({ drafts });
    const m = messagesFor($.reads.i18n.locale);
    // A refused draft keeps its backup, so Undo can still restore it once the new content is
    // cleared, unless another action took over the notice meanwhile.
    const current = $.model.undo;
    const kept =
      current === null || current.action === "Discarded"
        ? $.evolve({ drafts, undo: discardedUndo(current, refused) })
        : $.evolve({ drafts });
    return kept.send(
      Toast.Owner,
      Toast.add({
        id: "sidebar:restore-draft",
        variant: "error",
        title: m(msg("Failed to restore draft")),
        description: m(msg("The draft has new content.")),
      }),
    );
  });

/** The heading a group menu names, with the group's rows in its section. */
const headingOf = (ctx: Ctx, groupId: string, section: SidebarSection) =>
  ctx.derived.entries[section].find(
    (entry): entry is GroupHeading => entry._tag === "heading" && entry.group.id === groupId,
  );

function groupMenuItems(
  ctx: Ctx,
  heading: GroupHeading,
  presets: ReadonlyArray<SnoozePreset>,
): ReadonlyArray<SidebarMenuItem> {
  const operable = heading.members.every(
    (thread) => !ctx.model.readOnlyEnvironments.includes(thread.ref.environmentId),
  );
  const environments = new Set(heading.members.map((thread) => thread.ref.environmentId));
  const seen = new Set<string>();
  const destinations = heading.members.flatMap((thread) => {
    const key = projectKey(thread.groupProject);
    const project = ctx.derived.projectRowByKey.get(key);
    if (seen.has(key) || project === undefined || project.archived === true) return [];
    seen.add(key);
    return [
      {
        key,
        label: project.title,
        detail: environments.size > 1 ? (thread.environmentLabel ?? null) : null,
      },
    ];
  });
  return buildGroupHeadingMenuItems(
    {
      section: heading.section,
      destinations: operable ? destinations : [],
      canEdit:
        operable &&
        heading.members.every((thread) =>
          ctx.threadGroupEnvironments.includes(thread.ref.environmentId),
        ),
      canSettle: operable,
      canPin: operable,
      canSnooze: heading.members.every((thread) => canSnoozeNow(thread, ctx.derived.now)),
      snoozePresets: presets,
    },
    ctx.m,
  );
}

/** A group heading menu's item: every row the group lists in the section acts together. */
const groupMenuAction = (heading: GroupHeading, menuItemId: string) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const refs = heading.members.map((thread) => thread.ref);
    const each = (event: (thread: ScopedThreadRef) => SidebarEvents) =>
      $.combine(closeAndEmit(...refs.map(event)));
    if (menuItemId.startsWith("new-thread:")) {
      const key = menuItemId.slice("new-thread:".length);
      const project = ctx.derived.projectRowByKey.get(key);
      return project === undefined
        ? $.evolve({ menu: null })
        : $.combine(
            closeAndEmit(
              SidebarEvents.RequestedCreateThread({ project: project.ref, group: heading.group }),
            ),
          );
    }
    if (menuItemId === "snooze:custom") {
      return $.evolve({ menu: null, customSnooze: { threads: refs, groupId: heading.group.id } });
    }
    if (menuItemId.startsWith("snooze:")) {
      const until = pickPreset(ctx, menuItemId.slice("snooze:".length));
      return until === null ? $.evolve({ menu: null }) : $.combine(snoozeThreadsUntil(refs, until));
    }
    switch (menuItemId) {
      case "pin-group":
        return each((thread) => SidebarEvents.RequestedTogglePinThread({ thread, pinned: true }));
      case "unpin-group": {
        // Every pinned member, beyond the rows listed here, or it brings the group back to Pinned.
        const pinned = ctx.props.threads.filter(
          (thread) => thread.group?.id === heading.group.id && thread.pinned === true,
        );
        return $.combine(
          closeAndEmit(
            ...pinned.map((thread) =>
              SidebarEvents.RequestedTogglePinThread({ thread: thread.ref, pinned: false }),
            ),
          ),
        );
      }
      case "settle-group":
        return each((thread) => SidebarEvents.RequestedSettleThread({ thread }));
      case "reopen-group":
        return each((thread) => SidebarEvents.RequestedUnsettleThread({ thread }));
      case "wake-group":
        return each((thread) => SidebarEvents.RequestedUnsnoozeThread({ thread }));
      case "rename-group":
      case "ungroup-group":
        return $.evolve({
          menu: null,
          groupDialog: {
            kind: menuItemId === "rename-group" ? "rename" : "dissolve",
            threads: [],
            group: heading.group,
            name: menuItemId === "rename-group" ? heading.group.name : "",
            ...(menuItemId === "rename-group" && heading.group.icon !== undefined
              ? { icon: heading.group.icon }
              : {}),
          },
        });
      default:
        return $.evolve({ menu: null });
    }
  });

/** Opens a group heading's menu at `x`, `y`. */
export const openedGroupMenu = (groupId: string, section: SidebarSection, x: number, y: number) =>
  SidebarDef.update(($) => {
    const menu = { target: "group" as const, groupId, section, x, y, submenu: null };
    return $.evolve({ menu });
  });

export function menuItemsFor(ctx: Ctx, menu: SidebarMenu): ReadonlyArray<SidebarMenuItem> {
  const presets = currentSnoozePresets(new Date(ctx.derived.now), ctx.m);
  if (menu.target === "group") {
    const heading = headingOf(ctx, menu.groupId, menu.section);
    return heading === undefined ? [] : groupMenuItems(ctx, heading, presets);
  }
  if (menu.target === "draft") {
    const found = draftOf(ctx, menu.draft);
    if (found === undefined) return [];
    return buildDraftMenuItems(
      {
        hasPath: found.project !== undefined,
        hasBranch: found.draft.branch !== undefined,
        hasProject: found.project !== undefined,
      },
      ctx.m,
    );
  }
  if (menu.target === "project") {
    const project = projectOf(ctx.derived, menu.project);
    return buildProjectMenuItems(
      {
        pinned: project?.pinned === true,
        // apps/web's `canPinProjectGroup`: every member on a host this session may change.
        canPin:
          project !== undefined &&
          project.archived !== true &&
          membersOf(project).every(
            (member) => !ctx.model.readOnlyEnvironments.includes(member.environmentId),
          ),
      },
      ctx.m,
    );
  }
  if (menu.target === "bulk") {
    const threads = threadsOf(ctx, listedSelection(ctx));
    return buildBulkMenuItems(
      {
        count: threads.length,
        settleCount: threads.filter((thread) => thread.settled !== true).length,
        canSnooze: threads.every((thread) => canSnoozeNow(thread, ctx.derived.now)),
        pinnedCount: threads.filter((thread) => thread.pinned === true).length,
        markUnreadCount: threads.filter(canMarkUnread).length,
        canOperate: threads.every(
          (thread) => !ctx.model.readOnlyEnvironments.includes(thread.ref.environmentId),
        ),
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
  return buildSidebarThreadMenuItems(
    {
      canOperate: !ctx.model.readOnlyEnvironments.includes(thread.ref.environmentId),
      branch: thread.branch,
      isPinned: thread.pinned === true,
      isSettled: thread.settled === true,
      isSnoozed: isSnoozedNow(thread, ctx.derived.now),
      canSnoozeNow: canSnoozeNow(thread, ctx.derived.now),
      isRegeneratingTitle: thread.titleRegenerating === true,
      isRunning: isThreadActiveStatus(thread.status),
      hasCompletedRun: canMarkUnread(thread),
      canToggleUnread:
        !isUnreadThread(thread) &&
        !ctx.model.readOnlyEnvironments.includes(thread.ref.environmentId),
      canRename: menu.origin !== true,
      snoozePresets: presets,
      canShareWithGuest: ctx.model.guestSharingEnvironments.includes(thread.ref.environmentId),
      // Subagent threads are never sidebar rows.
      canMoveWorkspace:
        thread.handoffActive !== true &&
        ctx.model.workspaceMoveEnvironments.includes(thread.ref.environmentId),
      // apps/web canMoveThreadsAtom: links offered and moves allowed, with no move under way.
      canContinueElsewhere:
        thread.handoffActive !== true &&
        ctx.linkEnvironments.includes(thread.ref.environmentId) &&
        !ctx.model.readOnlyEnvironments.includes(thread.ref.environmentId),
      canTurnIntoProject: canTurnIntoProject(ctx, thread),
      confirmsDelete: ctx.props.confirmThreadDelete !== false,
      ...(ctx.props.threadPopouts === undefined
        ? {}
        : {
            canPopout: true,
            isPoppedOut: ctx.props.threadPopouts.poppedOut.includes(threadKey(thread.ref)),
          }),
      ...(ctx.threadGroupEnvironments.includes(thread.ref.environmentId)
        ? { grouped: thread.group !== undefined }
        : {}),
      // apps/web: only the open thread's menu, which the shortcuts act on.
      ...(isSelected(ctx, thread.ref) ? { shortcutLabel: ctx.shortcutLabel } : {}),
    },
    ctx.m,
  );
}

/** Every thread in group `groupId`, archived ones included: a rename or ungroup covers them all. */
const groupMembersOf = (ctx: Ctx, groupId: string) =>
  [...ctx.props.threads, ...(ctx.props.archivedThreads ?? [])].filter(
    (thread) => thread.group?.id === groupId,
  );

/** The groups the sidebar lists, by name, as apps/web's dialog offers them. */
export const listedGroups = (ctx: Ctx) => joinableThreadGroups(ctx.props.threads);

/** apps/web's ThreadGroupDialog submit: join, create, rename or ungroup. */
export const submittedGroupDialog = (picked: ThreadGroup | undefined) =>
  SidebarDef.update(($) => {
    const dialog = $.model.groupDialog;
    if (dialog === null || dialog === undefined || dialog.saving === true) return $.model;
    const ctx = ctxFor($);
    // apps/web: control characters, such as a pasted tab, become spaces.
    const name = threadGroupName(dialog.name) ?? "";
    const saving = { groupDialog: { ...dialog, saving: true } };
    if (dialog.kind !== "add") {
      const group = dialog.group;
      if (
        group === null ||
        (dialog.kind === "rename" && (name === "" || dialog.iconInvalid === true))
      ) {
        return $.model;
      }
      const target =
        dialog.kind === "rename"
          ? { id: group.id, name, ...(dialog.icon === undefined ? {} : { icon: dialog.icon }) }
          : null;
      return $.evolve(saving).run(
        ...groupSaveRun(
          groupMembersOf(ctx, group.id).map((thread) =>
            SidebarOperation.SetThreadGroup({
              thread: thread.ref,
              group: target,
              expectedGroup: thread.group ?? null,
            }),
          ),
        ),
      );
    }
    // Match only offered groups so typing a name cannot silently reopen a settled group.
    const target =
      picked ?? listedGroups(ctx).find((group) => group.name.toLowerCase() === name.toLowerCase());
    if (target === undefined && name === "") return $.model;
    const threads = dialog.threads.map((ref) => ({
      thread: ref,
      expectedGroup: threadOf(ctx.derived, ref)?.group ?? null,
    }));
    return $.evolve(saving).run(
      ...groupSaveRun(
        target === undefined
          ? [SidebarOperation.JoinNewThreadGroup({ threads, name })]
          : threads.map(({ thread, expectedGroup }) =>
              SidebarOperation.SetThreadGroup({ thread, group: target, expectedGroup }),
            ),
      ),
    );
  });

/** apps/web's ThreadGroupDialog: closes once every thread moved, else keeps the failed ones. */
export const savedGroupDialog = (failed: ReadonlyArray<ScopedThreadRef>, message: string | null) =>
  SidebarDef.update(($) => {
    const dialog = $.model.groupDialog;
    if (dialog == null || dialog.saving !== true) return $.model;
    if (failed.length === 0) return $.evolve({ groupDialog: null });
    // Moved threads no longer match their snapshot group, so a retry resends only the rest.
    const { saving: _saved, ...rest } = dialog;
    return $.evolve({
      groupDialog: dialog.kind === "add" ? { ...rest, threads: failed } : rest,
      error: message ?? $.model.error,
    });
  });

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

const closeMenu = SidebarDef.update(($) => $.evolve({ menu: null }));

/** Closes the menu and runs `operations`. */
const closeAndRun = (operations: ReadonlyArray<SidebarOperation>) =>
  SidebarDef.update(($) => $.evolve({ menu: null }).run(...operationsRun(operations)));

/** Closes the menu and reports `events`. */
const closeAndEmit = (...events: ReadonlyArray<SidebarEvents>) =>
  SidebarDef.update(($) => $.evolve({ menu: null }).emit(...events));

/**
 * A menu item pressed. `menu` is the menu it belongs to, when that isn't the open one: a submenu's
 * item names its menu itself.
 */
/**
 * A choice in a pop-out's menu opens its dialog in that window, as apps/web's DialogWindow opens
 * in the window the user is working in.
 */
export const pressedMenuItem = (menuItemId: string, menu?: SidebarMenu) =>
  SidebarDef.update(($) => {
    const open = menu ?? $.model.menu;
    const popout = open?.target === "thread" || open?.target === "bulk" ? open.popout : undefined;
    if (popout === undefined) return $.combine(pressedMenuItemHere(menuItemId, menu));
    const before = $.model;
    return $.combine(pressedMenuItemHere(menuItemId, menu), ($) =>
      $.evolve({
        confirm: (confirm) =>
          confirm !== null && before.confirm === null ? { ...confirm, popout } : confirm,
        customSnooze: (snooze) =>
          snooze !== null && before.customSnooze === null ? { ...snooze, popout } : snooze,
        guestShare: (share) =>
          share !== null && before.guestShare === null ? { ...share, popout } : share,
        groupDialog: (dialog) =>
          dialog != null && before.groupDialog == null ? { ...dialog, popout } : dialog,
      }),
    );
  });

const pressedMenuItemHere = (menuItemId: string, menu?: SidebarMenu) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const open = menu ?? $.model.menu;
    if (open === null) return $.model;
    const item = findMenuItem(menuItemsFor(ctx, open), menuItemId);
    if (!item || item.disabled) return $.model;
    if (item.children) {
      return $.evolve({ menu: { ...open, submenu: open.submenu === item.id ? null : item.id } });
    }
    if (open.target === "project") return $.combine(projectMenuAction(open.project, menuItemId));
    if (open.target === "draft") return $.combine(draftMenuAction(open.draft, menuItemId));
    if (open.target === "group") {
      const heading = headingOf(ctx, open.groupId, open.section);
      return heading === undefined
        ? $.evolve({ menu: null })
        : $.combine(groupMenuAction(heading, menuItemId));
    }
    const refs = open.target === "bulk" ? listedSelection(ctx) : [open.thread];
    if (menuItemId === "group") {
      return $.evolve({
        menu: null,
        groupDialog: { kind: "add", threads: refs, group: null, name: "" },
      });
    }
    if (menuItemId === "ungroup") {
      return $.combine(
        closeAndRun(
          refs.flatMap((ref) => {
            const group = threadOf(ctx.derived, ref)?.group;
            return group === undefined
              ? []
              : [
                  SidebarOperation.SetThreadGroup({
                    thread: ref,
                    group: null,
                    expectedGroup: group,
                  }),
                ];
          }),
        ),
      );
    }
    if (menuItemId.startsWith("snooze:")) {
      if (menuItemId === "snooze:custom") {
        return $.evolve({
          menu: null,
          customSnooze: { threads: refs },
        });
      }
      const until = pickPreset(ctx, menuItemId.slice("snooze:".length));
      return until === null ? $.evolve({ menu: null }) : $.combine(snoozeThreadsUntil(refs, until));
    }
    if (open.target === "bulk") {
      switch (menuItemId) {
        case "settle":
          return $.combine(settleThreads(refs));
        case "unpin":
          return $.combine(unpinThreads(refs));
        case "regenerate-title":
          return $.evolve({ menu: null, selection: [] }).run(
            ...operationsRun(
              threadsOf(ctx, refs)
                .filter((thread) => thread.titleRegenerating !== true)
                .map((thread) => SidebarOperation.RegenerateTitle({ thread: thread.ref })),
            ),
          );
        case "mark-unread":
          return $.evolve({ menu: null, selection: [] }).emit(
            ...threadsOf(ctx, refs)
              .filter(canMarkUnread)
              .map((thread) => SidebarEvents.RequestedMarkThreadUnread({ thread: thread.ref })),
          );
        case "delete":
          return $.combine(deleteThreads(refs));
        default:
          return $.combine(closeMenu);
      }
    }
    const thread = threadOf(ctx.derived, open.thread);
    if (!thread) return $.combine(closeMenu);
    const project = projectOf(ctx.derived, thread.groupProject);
    const ref = thread.ref;
    switch (menuItemId) {
      case "pin":
        return $.combine(
          closeAndEmit(SidebarEvents.RequestedTogglePinThread({ thread: ref, pinned: true })),
        );
      case "unpin":
        return $.combine(unpinThreads([ref]));
      case "settle":
        return $.combine(settleThreads([ref]));
      case "unsettle":
        return $.combine(unsettleThreads([ref]));
      case "unsnooze":
        return $.combine(closeAndEmit(SidebarEvents.RequestedUnsnoozeThread({ thread: ref })));
      case "rename":
        return $.combine(startRename(ref));
      case "regenerate-title":
        return $.combine(closeAndRun([SidebarOperation.RegenerateTitle({ thread: ref })]));
      case "mark-unread":
        return $.combine(closeAndEmit(SidebarEvents.RequestedMarkThreadUnread({ thread: ref })));
      case "fork":
        return $.combine(closeAndEmit(SidebarEvents.RequestedForkThread({ thread: ref })));
      case "new-thread-on-branch":
        return thread.branch
          ? $.combine(
              closeAndEmit(
                SidebarEvents.RequestedCreateThreadOnBranch({
                  // The thread's own project, not the group's it shows under.
                  project: thread.memberProject?.ref ?? thread.groupProject,
                  branch: thread.branch,
                }),
              ),
            )
          : $.combine(closeMenu);
      case "copy-path": {
        // apps/web's: the thread's own project folder, not that of the group it shows under.
        const path =
          thread.worktreePath ??
          thread.memberProject?.workspaceRoot ??
          project?.workspaceRoot ??
          null;
        return path === null
          ? $.evolve({
              menu: null,
              error: ctx.m(msg("This thread does not have a workspace path to copy.")),
            })
          : $.combine(closeAndRun([SidebarOperation.CopyText({ text: path })]));
      }
      case "copy-branch":
        return $.combine(
          closeAndRun(thread.branch ? [SidebarOperation.CopyText({ text: thread.branch })] : []),
        );
      case "copy-thread":
        return $.combine(
          closeAndRun([SidebarOperation.CopyThreadChip({ thread: ref, title: thread.title })]),
        );
      case "copy-thread-id":
        return $.combine(closeAndRun([SidebarOperation.CopyText({ text: ref.threadId })]));
      case "archive":
        return $.combine(archiveThread(ref));
      case "share-guest":
        return $.evolve({
          menu: null,
          guestShare: {
            thread: ref,
            shareId: null,
            url: null,
            expiresAt: null,
            error: null,
            creating: false,
          },
        });
      case "turn-into-project":
        return $.combine(closeAndRun([SidebarOperation.TurnIntoProject({ thread: ref })]));
      case "move-workspace":
        return $.combine(closeAndEmit(SidebarEvents.RequestedMoveThreadWorkspace({ thread: ref })));
      case "continue-elsewhere":
        return $.combine(closeAndEmit(SidebarEvents.RequestedThreadHandoff({ thread: ref })));
      case "popout":
        return $.combine(
          closeAndEmit(
            SidebarEvents.RequestedThreadPopout({
              thread: ref,
              open: !(ctx.props.threadPopouts?.poppedOut.includes(threadKey(ref)) ?? false),
            }),
          ),
        );
      case "delete":
        return $.combine(deleteThreads([ref]));
      default:
        return $.combine(closeMenu);
    }
  });

export const projectMenuAction = (ref: ScopedProjectRef, menuItemId: string) =>
  SidebarDef.update(($) => {
    const project = projectOf(ctxFor($).derived, ref);
    if (!project) return $.evolve({ menu: null });
    switch (menuItemId) {
      case "new-thread":
        return $.combine(closeAndEmit(SidebarEvents.RequestedCreateThread({ project: ref })));
      case "copy-path":
        return $.combine(closeAndRun([SidebarOperation.CopyText({ text: project.workspaceRoot })]));
      case "pin":
      case "unpin":
        return $.combine(
          closeAndRun([
            SidebarOperation.PinProject({
              project: ref,
              members: membersOf(project),
              pinned: menuItemId === "pin",
            }),
          ]),
        );
      case "project-settings":
        return $.combine(
          closeAndEmit(SidebarEvents.RequestedOpenProjectSettings({ project: ref })),
        );
      default:
        return $.evolve({ menu: null });
    }
  });

const draftMenuAction = (key: string, menuItemId: string) =>
  SidebarDef.update(($) => {
    const found = draftOf(ctxFor($), key);
    if (found === undefined) return $.evolve({ menu: null });
    const { draft, project } = found;
    switch (menuItemId) {
      case "copy-path":
        return $.combine(
          closeAndRun(project ? [SidebarOperation.CopyText({ text: project.workspaceRoot })] : []),
        );
      case "copy-branch":
        return $.combine(
          closeAndRun(draft.branch ? [SidebarOperation.CopyText({ text: draft.branch })] : []),
        );
      case "project-settings":
        return project
          ? $.combine(
              closeAndEmit(SidebarEvents.RequestedOpenProjectSettings({ project: project.ref })),
            )
          : $.evolve({ menu: null });
      case "discard":
        return $.combine(discardDraft(key)).evolve({ menu: null });
      default:
        return $.evolve({ menu: null });
    }
  });

export const confirmDialog = SidebarDef.update(($) => {
  const confirm = $.model.confirm;
  if (confirm === null) return $.model;
  if (confirm.kind === "archive-thread") {
    const archived = archiveNow(ctxFor($), confirm.threads);
    return $.evolve({ confirm: null, undo: archived.undo }).emit(...archived.events);
  }
  if (confirm.kind === "unpin-threads") return $.combine(unpinNow(confirm.threads));
  return $.evolve({ confirm: null, selection: [] }).emit(
    SidebarEvents.RequestedDeleteThreads({ threads: confirm.threads }),
  );
});

/** Archives at once, or asks first when the confirm-archive setting is on. */
export const archiveThread = (ref: ScopedThreadRef) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const thread = threadOf(ctx.derived, ref);
    if (!thread) return $.evolve({ menu: null });
    if (ctx.props.confirmThreadArchive === true) {
      return $.evolve({
        menu: null,
        confirm: { kind: "archive-thread", threads: [ref], title: thread.title },
      });
    }
    const archived = archiveNow(ctx, [ref]);
    return $.evolve({ menu: null, undo: archived.undo }).emit(...archived.events);
  });

/** A snooze preset picked from a row's clock menu. */
export const pickedSnoozePreset = (thread: ScopedThreadRef, presetId: string) =>
  SidebarDef.update(($) => {
    if (presetId === "custom") {
      return $.evolve({
        snoozeMenuThread: null,
        customSnooze: { threads: [thread] },
      });
    }
    const until = pickPreset(ctxFor($), presetId);
    return until === null
      ? $.evolve({ snoozeMenuThread: null })
      : $.combine(snoozeThreadsUntil([thread], until), ($) => $.evolve({ snoozeMenuThread: null }));
  });

/**
 * apps/web's older settled shelf growth: the environments at the shelf's frontier read their
 * next page, below the oldest row each has loaded, while the shelf lists fewer than it shows.
 */
const delegatedFromOf = (props: SidebarProps, environmentId: EnvironmentId) => {
  const delegatedFrom = props.olderSettledCuts?.find(
    (entry) => entry.environmentId === environmentId,
  )?.cut.delegatedFrom;
  return delegatedFrom === undefined || delegatedFrom.length === 0 ? {} : { delegatedFrom };
};

export const loadOlderSettled = SidebarDef.update(($) => {
  const reads = ctxFor($).derived.olderToLoad;
  if (reads.length === 0) return $.model;
  const older = $.model.olderSettled;
  return $.evolve({
    olderSettled: {
      ...older,
      environments: {
        ...older.environments,
        ...Object.fromEntries(
          reads.map((read) => [
            read.environmentId,
            {
              remaining: older.environments[read.environmentId]?.remaining ?? null,
              loading: true,
              failed: false,
            },
          ]),
        ),
      },
    },
  }).run(
    ...reads.map((read) =>
      LoadOlderSettled.make({
        ...read,
        generation: older.generation,
        // Each server takes its own projects' bare ids.
        projectIds: $.model.projectScope.flatMap((ref) =>
          ref.environmentId === read.environmentId ? [ref.projectId] : [],
        ),
        ...delegatedFromOf($.props, read.environmentId),
      }),
    ),
  );
});

/** A page an environment read, unless the filter started the tail over since. */
export const loadedOlderSettled = (input: {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly threads: ReadonlyArray<SidebarThread>;
  readonly remaining: number;
}) =>
  SidebarDef.update(($) => {
    const older = $.model.olderSettled;
    if (input.generation !== older.generation) return $.model;
    const add = SidebarDef.update(($) =>
      $.evolve({
        olderSettled: {
          ...older,
          threads: [...older.threads, ...input.threads],
          environments: {
            ...older.environments,
            [input.environmentId]: { remaining: input.remaining, loading: false, failed: false },
          },
        },
      }),
    );
    return $.combine(add, loadOlderSettled);
  });

/** Retry: every environment whose read failed reads that page again. */
export const retryOlderSettled = SidebarDef.update(($) => {
  const older = $.model.olderSettled;
  const environments = Object.fromEntries(
    Object.entries(older.environments).map(([id, env]) => [id, { ...env, failed: false }]),
  );
  const clear = SidebarDef.update(($) => $.evolve({ olderSettled: { ...older, environments } }));
  return $.combine(clear, loadOlderSettled);
});

/** The shared custom snooze dialog's pick, for the threads it was opened for. */
export const snoozeCustomUntil = (snoozedUntil: string) =>
  SidebarDef.update(($) => {
    const custom = $.model.customSnooze;
    if (custom === null) return $.model;
    const ctx = ctxFor($);
    // apps/web's threadGroupSnoozeTargets: a member can move to Snoozed on another device while
    // the dialog is open, and keeps its own wake time.
    const threads =
      custom.groupId === undefined
        ? custom.threads
        : threadsOf(ctx, custom.threads)
            .filter(
              (thread) =>
                thread.group?.id === custom.groupId && !hasActiveSnooze(thread, ctx.derived.now),
            )
            .map((thread) => thread.ref);
    if (threads.length === 0) return $.evolve({ customSnooze: null });
    return $.combine(snoozeThreadsUntil(threads, snoozedUntil), ($) =>
      $.evolve({ customSnooze: null }),
    );
  });

export const submitAddProject = SidebarDef.update(($) => {
  const path = $.model.addProjectPath?.trim() ?? "";
  if (path.length === 0) return $.model;
  return $.evolve({ addProjectPath: null, projectFilterOpen: false }).run(
    ...operationsRun([
      SidebarOperation.AddProject({ workspaceRoot: path, title: inferProjectTitleFromPath(path) }),
    ]),
  );
});

/** apps/web's recent thread searches keep a query once it is cleared, used or finds nothing. */
export const rememberSearch = SidebarDef.update(($) => {
  const queries = searchQueriesOf($.reads.searchHistory);
  const next = rememberSearchQuery(queries, $.model.search);
  return next === queries ? $.model : $.run(StoredSearchHistory.set(searchHistoryFile(next)));
});

export const clearSearch = SidebarDef.update(($) =>
  $.combine(rememberSearch).evolve({
    search: "",
    searchHighlight: null,
    searchKeyboardHighlight: false,
  }),
);

/** apps/web: an opened, empty search field lists the recent searches in place of the threads. */
export const showsRecentSearches = (
  model: { readonly recentSearchesOpen: boolean; readonly search: string },
  queries: ReadonlyArray<string>,
) => model.recentSearchesOpen && model.search.trim().length === 0 && queries.length > 0;

export const clickedSearch = SidebarDef.update(($) =>
  $.model.recentSearchesOpen ||
  $.model.search.trim().length > 0 ||
  searchQueriesOf($.reads.searchHistory).length === 0
    ? $.model
    : $.evolve({ recentSearchesOpen: true }),
);

export const pickedRecentSearch = (query: string) =>
  SidebarDef.update(($) =>
    $.evolve({
      search: query,
      searchHighlight: null,
      searchKeyboardHighlight: false,
      recentHighlight: null,
      recentSearchesOpen: false,
    }).run(HtmlCommand.focus(SearchInputRef, silent)),
  );

export const clearedSearchHistory = SidebarDef.update(($) =>
  $.evolve({ search: "", searchHighlight: null, recentHighlight: null })
    .run(StoredSearchHistory.set(searchHistoryFile([])))
    .run(HtmlCommand.focus(SearchInputRef, silent)),
);

const pressedRecentSearchKey = (key: string, queries: ReadonlyArray<string>) =>
  SidebarDef.update(($) => {
    const at = $.model.recentHighlight === null ? -1 : queries.indexOf($.model.recentHighlight);
    switch (key) {
      case "ArrowDown":
      case "ArrowUp": {
        const step = key === "ArrowDown" ? 1 : -1;
        const from = at < 0 && step < 0 ? 0 : at;
        const query = queries[(from + step + queries.length) % queries.length] ?? null;
        return $.evolve({ recentHighlight: query, searchKeyboardHighlight: true });
      }
      case "Enter": {
        const query = at < 0 ? undefined : queries[at];
        return query === undefined ? $.model : $.combine(pickedRecentSearch(query));
      }
      default:
        return $.model;
    }
  });

/**
 * Where the highlighted search result is: its thread's row, wherever late rows put it, or the
 * first row for a new query (apps/web's `searchHighlightKey`).
 */
export const searchHighlightIndex = (
  visible: ReadonlyArray<ScopedThreadRef>,
  highlight: string | null,
) => Math.max(0, highlight === null ? 0 : visible.findIndex((ref) => threadKey(ref) === highlight));

/** Moves the highlight to `ref`, holding the results' order so late rows can't move it. */
const highlightSearchResult = (ref: ScopedThreadRef, scroll: boolean) =>
  SidebarDef.update(($) => {
    const key = threadKey(ref);
    const moved = $.evolve({
      searchHighlight: key,
      searchKeyboardHighlight: scroll,
      messageOrder: lockedMessageOrder(ctxFor($).derived.messageOrder),
    });
    return scroll
      ? moved.run(
          HtmlCommand.scrollIntoView(ThreadRowRef.at(key), () => Component.noop, {
            block: "nearest",
          }),
        )
      : moved;
  });

export const hoveredSearchResult = (ref: ScopedThreadRef) =>
  SidebarDef.update(($) =>
    $.model.searchHighlight === threadKey(ref)
      ? $.model
      : $.combine(highlightSearchResult(ref, false)),
  );

export const pressedSearchKey = (key: string, held: boolean) =>
  SidebarDef.update(($) => {
    if (key === "Escape") {
      if (held) return $.model;
      return $.model.search.length > 0
        ? $.combine(clearSearch)
        : $.evolve({ recentHighlight: null }).run(HtmlCommand.blur(SearchInputRef, silent));
    }
    const queries = searchQueriesOf($.reads.searchHistory);
    if (showsRecentSearches($.model, queries))
      return $.combine(pressedRecentSearchKey(key, queries));
    const firstRecent = queries[0];
    if (key === "ArrowDown" && $.model.search.trim().length === 0 && firstRecent !== undefined) {
      return $.evolve({
        recentSearchesOpen: true,
        recentHighlight: firstRecent,
        searchKeyboardHighlight: true,
      });
    }
    const visible = ctxFor($).derived.visibleThreads;
    const count = visible.length;
    const at = searchHighlightIndex(visible, $.model.searchHighlight);
    switch (key) {
      case "ArrowDown":
      case "ArrowUp": {
        const target = visible[(at + (key === "ArrowDown" ? 1 : -1) + count) % count];
        return target === undefined ? $.model : $.combine(highlightSearchResult(target, true));
      }
      case "Enter": {
        const target = visible[at];
        const remembered = $.combine(rememberSearch);
        return target ? remembered.emit(selectedThreadEvent(ctxFor($), target)) : remembered;
      }
      default:
        return $.model;
    }
  });

/**
 * Keeps the message results' order as a machine answers. It re-ranks freely until every machine
 * has answered (this answer still ranks unlocked), then holds, as apps/web's `isSettled`.
 */
export const answeredMessageSearch = SidebarDef.update(($) => {
  const order = ctxFor($).derived.messageOrder;
  return $.evolve({
    messageOrder: messageSearchWaiting(messageSearchOf($.queries))
      ? order
      : lockedMessageOrder(order),
  });
});

/** apps/web's THREAD_SEARCH_SETTLE_MS passed with a machine still answering: the order holds. */
export const settledMessageOrder = (query: string) =>
  SidebarDef.update(($) =>
    $.model.search.trim() === query
      ? $.evolve({ messageOrder: lockedMessageOrder(ctxFor($).derived.messageOrder) })
      : $.model,
  );

export const pressedShortcut = (command: string) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const selected = ctx.props.selectedThread;
    const jumpIndex = threadJumpIndexFromCommand(command);
    if (jumpIndex !== null) {
      const target = ctx.derived.visibleThreads[jumpIndex];
      return target
        ? $.evolve({ jumpHints: false }).emit(SidebarEvents.SelectedThread({ thread: target }))
        : $.model;
    }
    switch (command) {
      case "thread.previous":
      case "thread.next": {
        const target = resolveAdjacentThread(
          ctx.derived.visibleThreads,
          selected,
          command === "thread.previous" ? "previous" : "next",
        );
        return target ? $.emit(SidebarEvents.SelectedThread({ thread: target })) : $.model;
      }
      case "thread.settle": {
        if (selected === null) return $.model;
        const thread = threadOf(ctx.derived, selected);
        if (!thread) return $.model;
        return thread.settled === true
          ? $.combine(unsettleThreads([selected]))
          : $.combine(settleThreads($.model.selection.length > 1 ? $.model.selection : [selected]));
      }
      // apps/web: a finished result the user hasn't seen counts as seen as of the thread's last
      // change; otherwise it's marked unread again.
      case "thread.toggleRead": {
        const thread = selected === null ? undefined : threadOf(ctx.derived, selected);
        if (
          !thread ||
          !canMarkUnread(thread) ||
          thread.status === "interrupted" ||
          thread.status === "cancelled" ||
          $.model.readOnlyEnvironments.includes(thread.ref.environmentId)
        ) {
          return $.model;
        }
        if (!isUnreadThread(thread)) {
          return $.emit(SidebarEvents.RequestedMarkThreadUnread({ thread: thread.ref }));
        }
        const completedAt = thread.latestRunCompletedAt ?? thread.updatedAt;
        const visitedAt =
          Date.parse(thread.updatedAt) > Date.parse(completedAt) ? thread.updatedAt : completedAt;
        return $.run(
          ...operationsRun([SidebarOperation.VisitThread({ thread: thread.ref, visitedAt })]),
        );
      }
      case "thread.pin": {
        if (selected === null) return $.model;
        const thread = threadOf(ctx.derived, selected);
        return thread ? $.combine(togglePin(selected, thread.pinned !== true)) : $.model;
      }
      case "thread.undo":
        return $.combine(runUndo);
      // apps/web's thread fallback, which names what it copied (a right-panel tab with its own
      // copy takes the key before this listener).
      case "thread.copyReference": {
        const thread = selected === null ? undefined : threadOf(ctx.derived, selected);
        if (!thread) return $.model;
        const item = copyReferenceItem(thread, {
          m: messagesFor($.reads.i18n.locale),
          keyed: (command) => ({ command, shortcut: undefined }),
        });
        return item?.action._tag === "CopyReference"
          ? $.run(CopyReference.make({ target: item.action.target }))
          : $.model;
      }
      default:
        return $.model;
    }
  });

/** Escape closes the topmost transient surface first. */
export const pressedEscape = SidebarDef.update(($) => {
  const model = $.model;
  if (model.menu !== null) return $.evolve({ menu: null });
  if (model.confirm !== null) return $.evolve({ confirm: null });
  if (model.customSnooze !== null) return $.evolve({ customSnooze: null });
  if (model.groupDialog != null) return $.evolve({ groupDialog: null });
  if (model.renaming !== null) return $.evolve({ renaming: null });
  if (model.addProjectPath !== null) return $.evolve({ addProjectPath: null });
  if (model.projectFilterOpen) return $.evolve({ projectFilterOpen: false, projectQuery: "" });
  if (model.selection.length > 0) return $.evolve({ selection: [] });
  return $.model;
});

/** `planPinnedReorder` orders rows by string id; the rows' `threadKey`s map its writes back. */
function planReorder(
  rows: ReadonlyArray<SidebarThread>,
  dragged: SidebarThread,
  target: SidebarThread,
  position: "before" | "after",
  orderKeyOf: (thread: SidebarThread) => string | null,
  topKey: string | null = null,
  include: (thread: SidebarThread) => boolean = () => true,
) {
  const byKey = new Map(rows.map((thread) => [threadKey(thread.ref), thread]));
  const draggedKey = threadKey(dragged.ref);
  const keys = [...byKey.keys()];
  const orderedIds = moveId(
    byKey.has(draggedKey) ? keys : [...keys, draggedKey],
    draggedKey,
    threadKey(target.ref),
    position,
  ).filter((key) => {
    const thread = byKey.get(key);
    return key === draggedKey || (thread !== undefined && include(thread));
  });
  const keysById = new Map<string, string | null>(
    rows.map((thread) => [threadKey(thread.ref), orderKeyOf(thread)]),
  );
  if (!keysById.has(draggedKey)) keysById.set(draggedKey, null);
  return planPinnedReorder({
    orderedIds,
    keysById,
    movedId: draggedKey,
    writableIds: new Set(orderedIds),
    topKey,
  }).map((write) => ({
    thread: write.id === draggedKey ? dragged.ref : byKey.get(write.id)!.ref,
    dragged: write.id === draggedKey,
    orderKey: write.orderKey,
  }));
}

const endDrag = SidebarDef.update(($) => $.evolve({ dragging: null }));

/**
 * apps/web's resolveSidebarDropTarget group rule: a thread dropped under a group's heading or
 * between its members joins the group; anywhere else in Pinned or Active it leaves its group,
 * except right below its own group's last member. Active lists groups above ungrouped threads,
 * so a drop there that lands on the other side of that line `crosses` and does nothing.
 */
function groupDrop(
  ctx: Ctx,
  section: "pinned" | "active",
  dragged: SidebarThread,
  target: SidebarThread,
  position: "before" | "after",
): {
  readonly grouped: boolean;
  readonly crosses: boolean;
  readonly operations: ReadonlyArray<SidebarOperation>;
} {
  const own = dragged.group ?? null;
  const rows = ctx.derived.entries[section].filter((entry) =>
    entry._tag === "heading"
      ? entry.members.some((member) => !sameThreadRef(member.ref, dragged.ref))
      : !sameThreadRef(entry.thread.ref, dragged.ref),
  );
  const index = rows.findIndex(
    (entry) => entry._tag === "thread" && sameThreadRef(entry.thread.ref, target.ref),
  );
  const before = rows[position === "before" ? index - 1 : index];
  const after = rows[position === "before" ? index : index + 1];
  const groupOf = (entry: SectionEntry | undefined) =>
    entry === undefined
      ? null
      : entry._tag === "heading"
        ? entry.group
        : (entry.thread.group ?? null);
  const above = groupOf(before);
  const next = !ctx.threadGroupEnvironments.includes(dragged.ref.environmentId)
    ? own
    : before?._tag === "heading"
      ? before.group
      : above !== null && (groupOf(after)?.id === above.id || above.id === own?.id)
        ? above
        : null;
  const crosses =
    section === "active" &&
    (next === null ? groupOf(after) !== null : before !== undefined && groupOf(before) === null);
  return {
    grouped: next !== null,
    crosses,
    operations:
      next?.id === own?.id
        ? []
        : [
            SidebarOperation.SetThreadGroup({
              thread: dragged.ref,
              group: next,
              expectedGroup: own,
            }),
          ],
  };
}

/** apps/web: a drop on a group's heading joins the group, whichever member is open. */
/** apps/web: folders own the order of the rows in them, so between folders only Pinned sorts. */
const folderOrderHolds = (ctx: ReturnType<typeof ctxFor>, from: string | null, to: string | null) =>
  ctx.derived.folders !== null && (from !== "pinned" || to !== "pinned");

export const droppedOnGroupHeading = (
  groupId: string,
  section: SidebarSection,
  draggedRef: ScopedThreadRef,
) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const dragged = threadOf(ctx.derived, draggedRef);
    const heading = headingOf(ctx, groupId, section);
    if (
      dragged === undefined ||
      heading === undefined ||
      folderOrderHolds(ctx, sectionOfThread(ctx.derived, dragged.ref), section) ||
      dragged.group?.id === groupId ||
      !ctx.threadGroupEnvironments.includes(dragged.ref.environmentId)
    ) {
      return $.combine(endDrag);
    }
    return $.evolve({ dragging: null }).run(
      ...operationsRun([
        SidebarOperation.SetThreadGroup({
          thread: dragged.ref,
          group: heading.group,
          expectedGroup: dragged.group ?? null,
        }),
      ]),
    );
  });

/** A section's rows as units that move whole: an ungrouped thread, or a group with its members. */
interface SectionUnit {
  readonly group: string | null;
  readonly threads: ReadonlyArray<SidebarThread>;
  /** The rows it shows: a heading's id and its listed members' keys, or the thread's key. */
  readonly rows: ReadonlyArray<string>;
}

const sectionUnits = (entries: ReadonlyArray<SectionEntry>) => {
  const units: Array<{
    group: string | null;
    threads: ReadonlyArray<SidebarThread>;
    rows: string[];
  }> = [];
  for (const entry of entries) {
    if (entry._tag === "heading") {
      units.push({ group: entry.group.id, threads: entry.members, rows: [entry.id] });
    } else if (entry.outline === null) {
      units.push({ group: null, threads: [entry.thread], rows: [threadKey(entry.thread.ref)] });
    } else units.at(-1)?.rows.push(threadKey(entry.thread.ref));
  }
  return units satisfies ReadonlyArray<SectionUnit>;
};

/**
 * apps/web's resolveSidebarDropTarget for a dragged heading: where its group lands, or null when
 * the drop is refused. It stays in its section and lands past the unit it is dropped on; in
 * Active, groups list above ungrouped threads, so a heading among those rows lands nowhere.
 */
function groupMoveOf(
  ctx: Ctx,
  input: {
    readonly groupId: string;
    readonly section: string;
    readonly onThread?: ScopedThreadRef | undefined;
    readonly onGroup?: string | undefined;
  },
) {
  const { section } = input;
  if (section !== "pinned" && section !== "active") return null;
  const units = sectionUnits(ctx.derived.entries[section]);
  const from = units.findIndex((unit) => unit.group === input.groupId);
  const onThread = input.onThread;
  const to = units.findIndex((unit) =>
    input.onGroup !== undefined
      ? unit.group === input.onGroup
      : onThread !== undefined &&
        unit.threads.some((thread) => sameThreadRef(thread.ref, onThread)),
  );
  const moving = units[from];
  const onto = units[to];
  if (moving === undefined || onto === undefined || to === from) return null;
  // Up, the group lands above the unit it was dropped on; down, below it.
  const rest = units.filter((unit) => unit !== moving);
  const pinned = section === "pinned";
  if (!pinned && rest[to - 1]?.group === null) return null;
  return { section, pinned, units, moving, onto, rest, to, up: to < from };
}

/**
 * apps/web's planSidebarGroupMove: a dragged heading carries its members past the unit it is
 * dropped on, within its section, and never into another group. The members take new keys in a
 * row, so the group stays one block. In Pinned, unpinned members follow the pinned ones.
 */
export const droppedGroup = (input: {
  readonly groupId: string;
  readonly section: SidebarSection;
  readonly onThread?: ScopedThreadRef | undefined;
  readonly onGroup?: string | undefined;
}) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    if (folderOrderHolds(ctx, input.section, input.section)) return $.model;
    const move = groupMoveOf(ctx, input);
    if (move === null) return $.model;
    const { pinned, units, moving, rest, to } = move;
    const workingShelf = ctx.props.workingShelf === true;
    const keyOf = (thread: SidebarThread) =>
      pinned
        ? thread.pinned === true
          ? (thread.pinOrderKey ?? null)
          : null
        : activeSortKeyOf(thread, workingShelf);
    // A unit sits at its first member's key; a neighbour with no key leaves no room to write.
    const lead = (unit: SectionUnit | undefined) => {
      const first = unit?.threads[0];
      return unit === undefined
        ? null
        : first === undefined
          ? undefined
          : (keyOf(first) ?? undefined);
    };
    // apps/web: Active orders groups and ungrouped threads each among their own kind.
    const before = lead(rest[to - 1]);
    const after = !pinned && rest[to]?.group === null ? null : lead(rest[to]);
    const members = moving.threads.filter((thread) => !pinned || thread.pinned === true);
    if (before === undefined || after === undefined || members.length === 0) return $.model;
    const taken = new Set(units.flatMap((unit) => unit.threads.map(keyOf)));
    const topKey = pinned ? null : activeOrderKeyAt(Date.parse(ctx.derived.now));
    let lower =
      before === null && topKey !== null && (after === null || topKey < after) ? topKey : before;
    const writes: Array<SidebarOperation> = [];
    for (const thread of members) {
      let key = pinOrderKeyBetween(lower, after);
      while (key !== null && taken.has(key)) key = pinOrderKeyBetween(key, after);
      if (key === null) return $.model;
      writes.push(
        pinned
          ? SidebarOperation.ReorderPinned({ thread: thread.ref, orderKey: key })
          : SidebarOperation.ReorderActive({ thread: thread.ref, orderKey: key }),
      );
      lower = key;
    }
    return $.evolve({ dragging: null }).run(...operationsRun(writes));
  });

/** apps/web: a row dropped back on its own place changes nothing, so it is not pinned. */
const staysPinned = (
  ctx: Ctx,
  dragged: SidebarThread,
  target: SidebarThread,
  position: "before" | "after",
  fromSection: string | null,
  grouping: ReadonlyArray<SidebarOperation>,
) => {
  if (fromSection !== "pinned" || grouping.length > 0) return false;
  const listed = ctx.derived.partition.pinned.map((thread) => threadKey(thread.ref));
  return moveId(listed, threadKey(dragged.ref), threadKey(target.ref), position).every(
    (key, index) => key === listed[index],
  );
};

type DropSlot = SidebarModel["dropSlot"];

/**
 * Where a drag over a thread row lands, under the same rules the drop follows; null when the drop
 * would be refused or changes nothing, as apps/web opens no gap for it.
 */
function threadRowSlot(
  ctx: Ctx,
  model: SidebarModel,
  input: { readonly thread: ScopedThreadRef; readonly y: number; readonly height: number },
): DropSlot {
  const target = threadOf(ctx.derived, input.thread);
  if (target === undefined) return null;
  const group = model.draggingGroup;
  if (group !== null) {
    const move = groupMoveOf(ctx, { ...group, onThread: input.thread });
    return move === null ? null : groupSlot(move.onto, move.up);
  }
  if (model.dragging === null) return null;
  const dragged = threadOf(ctx.derived, model.dragging.thread);
  if (dragged === undefined || sameThreadRef(dragged.ref, target.ref)) return null;
  const fromSection = sectionOfThread(ctx.derived, dragged.ref);
  const targetSection = sectionOfThread(ctx.derived, target.ref);
  if (fromSection === "working") return null;
  if (targetSection !== "pinned" && targetSection !== "active") return null;
  const position = input.y < input.height / 2 ? "before" : "after";
  const drop = groupDrop(ctx, targetSection, dragged, target, position);
  if (targetSection === "active" && drop.crosses) return null;
  if (
    targetSection === "pinned" &&
    staysPinned(ctx, dragged, target, position, fromSection, drop.operations)
  )
    return null;
  return { row: threadKey(target.ref), edge: position === "before" ? "top" : "bottom" };
}

const groupSlot = (unit: SectionUnit, up: boolean): DropSlot => {
  const row = up ? unit.rows[0] : unit.rows.at(-1);
  return row === undefined ? null : { row, edge: up ? "top" : "bottom" };
};

const sameSlot = (a: DropSlot, b: DropSlot) =>
  a === b || (a !== null && b !== null && a.row === b.row && a.edge === b.edge);

const showSlot = (slot: DropSlot) =>
  SidebarDef.update(($) =>
    sameSlot($.model.dropSlot, slot) ? $.model : $.evolve({ dropSlot: slot }),
  );

export const draggedOverThread = (input: {
  readonly thread: ScopedThreadRef;
  readonly y: number;
  readonly height: number;
}) => SidebarDef.update(($) => $.combine(showSlot(threadRowSlot(ctxFor($), $.model, input))));

/** A heading takes a dragged thread into its group, or a dragged heading past its group. */
export const draggedOverGroupHeading = (groupId: string, section: SidebarSection) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const heading = headingOf(ctx, groupId, section);
    const moving = $.model.draggingGroup;
    if (heading === undefined) return $.combine(showSlot(null));
    if (moving !== null) {
      const move = groupMoveOf(ctx, { ...moving, onGroup: groupId });
      return $.combine(showSlot(move === null ? null : groupSlot(move.onto, move.up)));
    }
    const dragged =
      $.model.dragging === null ? undefined : threadOf(ctx.derived, $.model.dragging.thread);
    const joins =
      dragged !== undefined &&
      dragged.group?.id !== groupId &&
      ctx.threadGroupEnvironments.includes(dragged.ref.environmentId);
    return $.combine(showSlot(joins ? { row: heading.id, edge: "bottom" } : null));
  });

export const leftDropRow = (row: string) =>
  SidebarDef.update(($) =>
    $.model.dropSlot?.row === row ? $.evolve({ dropSlot: null }) : $.model,
  );

export const droppedOnThread = (input: {
  readonly thread: ScopedThreadRef;
  readonly dragged: ScopedThreadRef;
  readonly y: number;
  readonly height: number;
}) =>
  SidebarDef.update(($) => {
    if (sameThreadRef(input.dragged, input.thread)) return $.combine(endDrag);
    const ctx = ctxFor($);
    const dragged = threadOf(ctx.derived, input.dragged);
    const target = threadOf(ctx.derived, input.thread);
    if (!dragged || !target) return $.combine(endDrag);
    const position = input.y < input.height / 2 ? "before" : "after";
    const targetSection = sectionOfThread(ctx.derived, target.ref);
    const fromSection = sectionOfThread(ctx.derived, dragged.ref);
    // apps/web's planSidebarThreadDrop: a Working row stays put, and a row dropped among the
    // settled ones settles.
    if (fromSection === "working" || folderOrderHolds(ctx, fromSection, targetSection)) {
      return $.combine(endDrag);
    }
    if (targetSection === "settled") {
      return fromSection === "settled"
        ? $.combine(endDrag)
        : $.combine(settleThreads([dragged.ref]), endDrag);
    }
    if (targetSection === "pinned") {
      const grouping = groupDrop(ctx, "pinned", dragged, target, position).operations;
      if (staysPinned(ctx, dragged, target, position, fromSection, grouping))
        return $.combine(endDrag);
      const writes = planReorder(
        ctx.derived.partition.pinned,
        dragged,
        target,
        position,
        (thread) => thread.pinOrderKey ?? null,
      );
      // apps/web: an unpinned member of a pinned group has no key to reorder. The key pins it.
      const reorders = writes
        .filter((write) => fromSection === "pinned" || !write.dragged)
        .map((write) =>
          threadOf(ctx.derived, write.thread)?.pinned === true
            ? SidebarOperation.ReorderPinned({ thread: write.thread, orderKey: write.orderKey })
            : SidebarOperation.PinAt({ thread: write.thread, orderKey: write.orderKey }),
        );
      const own = writes.find((write) => write.dragged);
      return $.evolve({ dragging: null }).run(
        ...operationsRun(
          fromSection === "pinned"
            ? [...grouping, ...reorders]
            : [
                SidebarOperation.PinAt({ thread: dragged.ref, orderKey: own?.orderKey }),
                ...grouping,
                ...reorders,
              ],
        ),
      );
    }
    if (targetSection === "active") {
      const unsettle =
        fromSection === "settled"
          ? [SidebarEvents.RequestedUnsettleThread({ thread: dragged.ref })]
          : fromSection === "snoozed"
            ? [SidebarEvents.RequestedUnsnoozeThread({ thread: dragged.ref })]
            : [];
      const drop = groupDrop(ctx, "active", dragged, target, position);
      if (drop.crosses) return $.combine(endDrag);
      const writes = planReorder(
        ctx.derived.partition.active,
        dragged,
        target,
        position,
        (thread) => activeSortKeyOf(thread, ctx.props.workingShelf === true),
        // Leaves space above the first Active row for future returns.
        activeOrderKeyAt(Date.parse(ctx.derived.now)),
        // apps/web: groups and ungrouped threads each keep their own order.
        (thread) => (thread.group !== undefined) === drop.grouped,
      );
      const grouping = drop.operations;
      const reorder = SidebarDef.update(($) =>
        $.evolve({ dragging: null })
          .emit(...unsettle)
          .run(
            ...operationsRun([
              ...grouping,
              ...writes.map((write) =>
                SidebarOperation.ReorderActive({ thread: write.thread, orderKey: write.orderKey }),
              ),
            ]),
          ),
      );
      return fromSection === "pinned"
        ? $.combine(unpinThreads([dragged.ref]), reorder)
        : $.combine(reorder);
    }
    return $.combine(endDrag);
  });

export const droppedOnSection = (section: string, dragged: ScopedThreadRef) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const from = sectionOfThread(ctx.derived, dragged);
    if (from === section || from === "working" || !threadOf(ctx.derived, dragged)) {
      return $.combine(endDrag);
    }
    switch (section) {
      case "settled":
        return $.combine(settleThreads([dragged]), endDrag);
      case "pinned":
        return $.evolve({ dragging: null }).emit(
          SidebarEvents.RequestedTogglePinThread({ thread: dragged, pinned: true }),
        );
      case "active": {
        const events =
          from === "pinned"
            ? [SidebarEvents.RequestedTogglePinThread({ thread: dragged, pinned: false })]
            : from === "settled"
              ? [SidebarEvents.RequestedUnsettleThread({ thread: dragged })]
              : from === "snoozed"
                ? [SidebarEvents.RequestedUnsnoozeThread({ thread: dragged })]
                : [];
        return $.evolve({ dragging: null }).emit(...events);
      }
      default:
        return $.combine(endDrag);
    }
  });

/** apps/web's group heading chevron: collapses or opens the group in that section. */
export const toggledThreadGroup = (section: SidebarSection, groupId: string) =>
  SidebarDef.update(($) =>
    $.run(
      StoredCollapsedGroups.set(
        toggledCollapse($.reads.collapsedGroups, collapseKey(section, groupId)),
      ),
    ),
  );

export const toggledShelf = (shelf: "settled" | "snoozed" | "working") =>
  SidebarDef.update(($) =>
    $.run(
      shelf === "settled"
        ? StoredSettledShelf.set(!$.reads.settledExpanded)
        : shelf === "snoozed"
          ? StoredSnoozedShelf.set(!$.reads.snoozedExpanded)
          : StoredWorkingShelf.set(!$.reads.workingExpanded),
    ),
  );

/** The width the sidebar is drawn at: the dragged one, or the saved one. */
export const sidebarWidthOf = (
  model: Pick<SidebarModel, "resizingWidth" | "titleWidth" | "settings">,
  reads: { readonly storedWidth: number },
) =>
  model.resizingWidth ??
  storedWidthOf(reads.storedWidth, minWidthOf(model.titleWidth, model.settings.interfaceFontSize));

/** Moves focus between rows, or opens and closes a header, as apps/web's sidebar tree. */
export const pressedTreeKey = (row: string, key: string) =>
  SidebarDef.update(($) => {
    const move = treeMove(treeRowsOf(ctxFor($), $.reads), row, key);
    if (move === null) return $.model;
    if (move._tag === "Toggle") {
      return move.toggle.kind === "folder"
        ? $.combine(toggledFolder(move.toggle.project))
        : $.combine(toggledShelf(move.toggle.shelf));
    }
    return $.run(
      move.row.element === "thread"
        ? HtmlCommand.focus(ThreadRowRef.at(move.row.id), silent)
        : HtmlCommand.focus(TreeButtonRef.at(move.row.id), silent),
    );
  });

const treeRowsOf = (ctx: Ctx, expanded: Inputs["reads"]) =>
  sidebarTreeRows({
    derived: ctx.derived,
    model: ctx.model,
    drafts: listedDrafts(ctx.model, unsentDraftProjectKey, ctx.props.environmentFilter?.excluded),
    expanded,
  });

/** Remembers the focused thread row and its shelf, so focus can follow it. */
export const focusedThreadRow = (row: string) =>
  SidebarDef.update(($) => {
    const ctx = ctxFor($);
    const rows = treeRowsOf(ctx, $.reads);
    const index = rows.findIndex((candidate) => candidate.id === row);
    const thread = ctx.derived.threadByKey.get(row);
    return $.evolve({
      focusedRow: {
        id: row,
        parent: rows[index]?.parent ?? null,
        index,
        shelf: shelfKeyOf(thread),
      },
    });
  });

export const leftThreadRow = (row: string) =>
  SidebarDef.update(($) =>
    $.model.focusedRow?.id === row ? $.evolve({ focusedRow: null }) : $.model,
  );

/**
 * The focused row's thread moved shelves, or went: focus follows it, else lands where it was.
 * Not scrolled to, as apps/web: a settled row goes to the bottom shelf, away from the reading.
 */
export const movedFocusedThread = (shelf: string) =>
  SidebarDef.update(($) => {
    const focused = $.model.focusedRow;
    if (focused === null || focused.shelf === shelf) return $.model;
    const target = focusTarget(treeRowsOf(ctxFor($), $.reads), focused);
    const moved = $.evolve({ focusedRow: { ...focused, shelf } });
    if (target === undefined) return moved;
    return moved.run(
      target.element === "thread"
        ? HtmlCommand.focus(ThreadRowRef.at(target.id), silent, { preventScroll: true })
        : HtmlCommand.focus(TreeButtonRef.at(target.id), silent, { preventScroll: true }),
    );
  });

export const showMoreSettled = SidebarDef.update(($) => {
  const grow = SidebarDef.update(($) =>
    $.evolve({ settledVisibleCount: (count) => count + SETTLED_PAGE_COUNT }),
  );
  // Older pages load only while the grown shelf lists fewer rows than it shows.
  return $.combine(grow, loadOlderSettled);
});

export const resizeByKey = (key: string) =>
  SidebarDef.update(($) => {
    const delta = key === "ArrowLeft" ? -16 : key === "ArrowRight" ? 16 : 0;
    if (delta === 0) return $.model;
    return $.run(
      StoredSidebarWidth.set(
        clampWidth(
          sidebarWidthOf($.model, $.reads) + delta,
          minWidthOf($.model.titleWidth, $.model.settings.interfaceFontSize),
        ),
      ),
    );
  });

/**
 * apps/web planForwardNavigation: the first row after `from`, wrapping when asked, that is neither
 * settled, snoozed nor parking along with it; none starts a new thread.
 */
const forwardFrom = (
  ctx: Ctx,
  from: ScopedThreadRef,
  wrap: boolean,
  parking: ReadonlyArray<ScopedThreadRef> = [],
) => {
  const refs = ctx.derived.visibleThreads;
  const index = refs.findIndex((ref) => sameThreadRef(ref, from));
  if (index === -1) return null;
  const order = wrap ? [...refs.slice(index + 1), ...refs.slice(0, index)] : refs.slice(index + 1);
  return (
    order.find((ref) => {
      const thread = threadOf(ctx.derived, ref);
      return (
        thread !== undefined &&
        thread.settled !== true &&
        !isSnoozedNow(thread, ctx.derived.now) &&
        !includesThread(parking, ref)
      );
    }) ?? null
  );
};

export const advanceFromThread = (seq: number, from: ScopedThreadRef, wrap: boolean) =>
  SidebarDef.update(($) =>
    $.emit(
      SidebarEvents.AdvancedFromThread({ seq, from, next: forwardFrom(ctxFor($), from, wrap) }),
    ),
  );

/** The threads Ctrl+Tab can open, by `threadKey`. */
const recentOpenable = (props: SidebarProps) =>
  new Map(props.threads.map((thread) => [threadKey(thread.ref), thread]));

/** apps/web: unsent draft sessions this window visited share the list, by their composer key. */
const recentDrafts = (model: Pick<SidebarModel, "drafts">) =>
  new Map(
    model.drafts.flatMap((draft) =>
      draftIdOfComposerKey(draft.key) === null ? [] : [[draft.key, draft] as const],
    ),
  );

/**
 * apps/web's RecentThreadSwitcher readList: this window's visits, topped up by recent activity.
 * The first row is covered unless this window is on its thread or draft.
 */
const recentListOf = (
  props: SidebarProps,
  model: Pick<SidebarModel, "drafts" | "recentVisits">,
  backwards: boolean,
) => {
  const threads = recentOpenable(props);
  const openable = new Set([...threads.keys(), ...recentDrafts(model).keys()]);
  const { keys, ownCount } = recentThreadList(model.recentVisits, openable, () =>
    [...threads].map(([key, thread]) => ({
      key,
      recentUse: Date.parse(threadActivityTimestamp(thread) ?? "") || 0,
    })),
  );
  const selected = props.selectedThread;
  const current = selected != null ? threadKey(selected) : (props.activeDraftKey ?? undefined);
  const covered = keys[0] === undefined || keys[0] !== current;
  return { keys, options: { backwards, covered, ownCount } };
};

/** Opens a recent row's thread or draft; one archived, deleted or discarded meanwhile stays shut. */
const openRecent = (key: string | null) =>
  SidebarDef.update(($) => {
    if (key === null) return $.model;
    const thread = recentOpenable($.props).get(key);
    if (thread !== undefined) return $.emit(SidebarEvents.SelectedThread({ thread: thread.ref }));
    const draftId = recentDrafts($.model).has(key) ? draftIdOfComposerKey(key) : null;
    return draftId === null
      ? $.model
      : $.run(Router.push(AppRoute, AppRoute.Draft({ params: { draftId } })).pipe(Command.asNoop));
  });

export const visitedThread = (key: string) =>
  SidebarDef.update(($) =>
    $.model.recentVisits[0] === key
      ? $.model
      : $.evolve({ recentVisits: [key, ...$.model.recentVisits.filter((visit) => visit !== key)] }),
  );

/** Ctrl+Tab: a tap flips back at once; held, the list opens while Ctrl stays down. */
export const pressedRecentThreads = (backwards: boolean, ctrl: boolean) =>
  SidebarDef.update(($) => {
    if ($.model.recentSwitcher !== null) return $.model;
    const list = recentListOf($.props, $.model, backwards);
    // Only Ctrl is held for the list; any other binding switches at once.
    if (!ctrl) return $.combine(openRecent(tapTarget(list.keys, list.options)));
    const { state } = openSwitcher(list.keys, list.options);
    return state === null
      ? $.model
      : $.evolve({
          jumpHints: false,
          recentSwitcher: { ...state, order: [...state.order], now: ctxFor($).derived.now },
        });
  });

export const steppedRecentSwitcher = (event: SwitcherEvent) =>
  SidebarDef.update(($) => {
    const open = $.model.recentSwitcher;
    if (open === null) return $.model;
    const result = updateSwitcher(open, event);
    return $.combine(
      ($) =>
        $.evolve({
          recentSwitcher:
            result.state === null
              ? null
              : { ...result.state, order: [...result.state.order], now: open.now },
        }),
      openRecent(result.switchTo),
    );
  });
