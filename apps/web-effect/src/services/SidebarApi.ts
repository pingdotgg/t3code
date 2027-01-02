import {
  CommandId,
  type EnvironmentId,
  type GuestShareId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { GuestShareListResult } from "@t3tools/contracts/guestShare";
import { ORCHESTRATION_V2_WS_METHODS, type ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ProjectSearchContentsError } from "@t3tools/contracts/project";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type PullRequestRef, type PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ThreadWorkspaceDestination, WS_METHODS } from "@t3tools/contracts/rpc";
import type { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import * as Operations from "@t3tools/client-runtime/operations";
import { ThreadCommandQueue, ThreadShellUpdates } from "@t3tools/client-runtime/state/threads";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { writeClipboardText } from "../lib/clipboardText.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { getOrphanedWorktreePathForThread, threadDeletionCascade } from "../lib/worktreeCleanup.ts";
import { projectShellSnapshot, ThreadItem } from "../model.ts";
import * as ServerConfig from "./ServerConfig.ts";

import type * as Environments from "./Environments.ts";
import { ClientError } from "./Environments.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { focusedClipboard } from "../lib/ownerWindow.ts";

/** What the connected server can do for the sidebar's thread menu. */
export interface SidebarEnvironmentInfo {
  readonly scratchWorkspaceRoot: string | null;
  readonly canTurnIntoProject: boolean;
  /** The server can move a thread to another project or folder on this machine. */
  readonly threadWorkspaceMoves: boolean;
  readonly guestSharing: boolean;
  readonly autoSettleOptOut: boolean;
  readonly serverVersion: string | null;
  /** Each provider instance's driver, for the rows' provider icons. */
  readonly providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly driver: string;
    readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  }>;
}

export const DEFAULT_ENVIRONMENT_INFO: SidebarEnvironmentInfo = {
  scratchWorkspaceRoot: null,
  canTurnIntoProject: false,
  threadWorkspaceMoves: false,
  guestSharing: false,
  autoSettleOptOut: false,
  serverVersion: null,
  providers: [],
};

export interface GuestShareLink {
  readonly shareId: GuestShareId;
  readonly url: string;
  readonly expiresAt: string;
  readonly guestName: string | null;
}

export interface OlderSettledPage {
  readonly threads: ReadonlyArray<ThreadItem>;
  /** Older settled threads still below this page, summed over projects. */
  readonly remaining: number;
}

export interface FileMatch {
  readonly path: string;
  readonly kind: string;
}

export interface ContentMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  /** The matched spans of `text`. */
  readonly ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

/** `truncated`: the server stopped at the limit, so there are more matches than these. */
export interface ContentSearchResult {
  readonly matches: ReadonlyArray<ContentMatch>;
  readonly truncated: boolean;
  /** The pattern wasn't a valid regular expression, so the server searched for it as text. */
  readonly invalidRegex: boolean;
}

/** apps/web's content search toggles. */
export interface ContentSearchOptions {
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
}

/** A thread's worktree that no other thread uses, which deleting the thread may remove. */
export interface OrphanedWorktree {
  readonly path: string;
  /** The checkout of the thread's project, which owns the worktree. */
  readonly projectCwd: string;
  /** The project's cleanup policy has the server remove it with the thread. */
  readonly removedByServer: boolean;
  /** The threads deleting this one deletes with it: its side chats and subagents. */
  readonly removedThreadIds: ReadonlyArray<ThreadId>;
  /** The thread is archived, so archived threads and projects can keep the worktree too. */
  readonly archived?: boolean | undefined;
}

export const ThreadMessageMatch = Schema.Struct({
  thread: ScopedThreadRef,
  snippet: Schema.String,
  /** Who wrote the matching message: the user, or the agent. */
  source: Schema.Literals(["user", "assistant"]),
  /** The message the snippet is from; older servers omit it. */
  messageId: Schema.optional(Schema.String),
  /** How well, how often and when the thread's messages match, which rank it; older servers omit them. */
  quality: Schema.optional(Schema.Number),
  hits: Schema.optional(Schema.Number),
  messageCreatedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ThreadMessageMatch = typeof ThreadMessageMatch.Type;

/** Message matches, plus the older settled threads the shell left out whose titles or messages match. */
export const ThreadSearchResults = Schema.Struct({
  matches: Schema.Array(ThreadMessageMatch),
  threads: Schema.Array(ThreadItem),
  /** With `titlesOnly`: matching side chats, subagents and workflow steps, for a link picker. */
  unlistedThreads: Schema.optional(Schema.Array(ThreadItem)),
});
export type ThreadSearchResults = typeof ThreadSearchResults.Type;

/* oxlint-disable t3code/no-untranslated-copy -- the UI has always shown these in English, followed by the server's own error */
const SIDEBAR_FAILURES = {
  reorderPinnedThread: "Reorder pinned threads failed",
  unsettleThread: "Unsettle thread failed",
  reorderActiveThread: "Reorder active threads failed",
  pinThread: "Pin thread failed",
  setThreadAutoSettle: "Update auto-settle failed",
  setThreadGroup: "Some threads could not be updated",
  visitThread: "Dismiss Woke notification failed",
  regenerateThreadTitle: "Regenerate title failed",
  addProject: "Add project failed",
  cloneProject: "Clone failed",
  updateProject: "Update project failed",
  searchThreadMessages: "Search failed",
  closeGuestShare: "Stop sharing failed",
  listGuestShares: "Could not load shared threads",
  turnThreadIntoProject: "Could not turn thread into a project",
  checkWorkspaceFolder: "Could not check the workspace folder",
  loadOlderSettled: "Could not load older threads",
  searchFiles: "File search failed",
  searchContents: "Content search failed",
  removeWorktree: "Remove worktree failed",
  refreshVcsStatus: "Refresh Git status failed",
  pullRequestSummary: "Could not load the pull request",
} as const;
/* oxlint-enable t3code/no-untranslated-copy */

export class SidebarRequestError extends Schema.TaggedError<SidebarRequestError>()(
  "SidebarRequestError",
  {
    operation: Schema.Literals([
      "reorderPinnedThread",
      "unsettleThread",
      "reorderActiveThread",
      "pinThread",
      "setThreadAutoSettle",
      "setThreadGroup",
      "visitThread",
      "regenerateThreadTitle",
      "addProject",
      "cloneProject",
      "updateProject",
      "searchThreadMessages",
      "closeGuestShare",
      "listGuestShares",
      "turnThreadIntoProject",
      "checkWorkspaceFolder",
      "loadOlderSettled",
      "searchFiles",
      "searchContents",
      "removeWorktree",
      "refreshVcsStatus",
      "pullRequestSummary",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return SIDEBAR_FAILURES[this.operation];
  }
}

/** The UI shows the server's own reason for refusing a guest link. */
class GuestShareCreateError extends Schema.TaggedError<GuestShareCreateError>()(
  "GuestShareCreateError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Guest link failed";
  }
}

/** The server refused a move; the UI shows its own reason, as apps/web does. */
export class ThreadWorkspaceMoveError extends Schema.TaggedError<ThreadWorkspaceMoveError>()(
  "ThreadWorkspaceMoveError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {}

export class ClipboardWriteError extends Schema.TaggedError<ClipboardWriteError>()(
  "ClipboardWriteError",
  { length: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Copy failed";
  }
}

export const SidebarError = Schema.Union([SidebarRequestError, ClientError]);
export type SidebarError = typeof SidebarError.Type;

/** What the UI shows for a failure, worded as the sidebar always has. */
const isProjectSearchContentsError = Schema.is(ProjectSearchContentsError);

/** The server's first index scan of a folder outlasted its timeout; apps/web retries these. */
export const isContentSearchScanTimeout = (error: SidebarError): boolean =>
  error._tag === "SidebarRequestError" &&
  error.operation === "searchContents" &&
  isProjectSearchContentsError(error.cause) &&
  error.cause.failure === "search_index_scan_timed_out";

/** apps/web's content-search error: the server's own reason, as its query errors show. */
export const contentSearchErrorText = (error: SidebarError): string =>
  (error._tag === "SidebarRequestError" ? errorDisplayMessage(error.cause) : null) ??
  sidebarErrorText(error);

export const sidebarErrorText = (
  error: SidebarError | GuestShareCreateError | ClipboardWriteError,
): string => {
  switch (error._tag) {
    case "SidebarRequestError":
    case "ClipboardWriteError":
      return `${error.message}: ${String(error.cause)}`;
    case "GuestShareCreateError":
      return typeof error.cause === "object" && error.cause !== null && "message" in error.cause
        ? String(error.cause.message)
        : `${error.message}: ${String(error.cause)}`;
    default:
      return error.message;
  }
};

// Sidebar, palette and keybinding operations that T3Server does not already cover.
export class SidebarApi extends Context.Service<
  SidebarApi,
  {
    readonly reorderPinnedThread: (input: {
      readonly threadId: ThreadId;
      readonly orderKey: string;
    }) => Effect.Effect<void, SidebarError>;
    /** Undo of a settle: un-settles and puts back the thread's earlier active position. */
    readonly restoreUnsettledThread: (input: {
      readonly threadId: ThreadId;
      readonly restoreUnsettledAt: string | null;
    }) => Effect.Effect<void, SidebarError>;
    readonly reorderActiveThread: (input: {
      readonly threadId: ThreadId;
      readonly orderKey: string;
    }) => Effect.Effect<void, SidebarError>;
    /** Pins at a given place, so undoing an unpin restores the old position. */
    readonly pinThreadAt: (input: {
      readonly threadId: ThreadId;
      readonly orderKey?: string | undefined;
    }) => Effect.Effect<void, SidebarError>;
    readonly setThreadAutoSettle: (input: {
      readonly threadId: ThreadId;
      readonly enabled: boolean;
    }) => Effect.Effect<void, SidebarError>;
    /**
     * apps/web's thread.group.set: joins a group, or leaves one with null. Refused when the thread
     * is no longer in `expectedGroup`, so a newer change wins.
     */
    readonly setThreadGroup: (input: {
      readonly threadId: ThreadId;
      readonly group: ThreadGroup | null;
      readonly expectedGroup: ThreadGroup | null;
    }) => Effect.Effect<void, SidebarError>;
    readonly regenerateThreadTitle: (threadId: ThreadId) => Effect.Effect<void, SidebarError>;
    /** Marks the thread seen as of `visitedAt`, as apps/web dismisses a Woke notification. */
    readonly visitThread: (input: {
      readonly threadId: ThreadId;
      readonly visitedAt: string;
    }) => Effect.Effect<void, SidebarError>;
    readonly addProject: (input: {
      readonly workspaceRoot: string;
      readonly title: string;
    }) => Effect.Effect<ProjectId, SidebarError>;
    /** apps/web's clone flow: the server clones the repository and adds it as a project. */
    readonly cloneProject: (input: {
      readonly title: string;
      readonly destinationPath: string;
      readonly remoteUrl?: string | undefined;
      readonly provider?: "github" | undefined;
      readonly repository?: string | undefined;
    }) => Effect.Effect<ProjectId, SidebarError>;
    readonly updateProject: (input: {
      readonly projectId: ProjectId;
      readonly title?: string | undefined;
      readonly pinned?: boolean | undefined;
      readonly archived?: boolean | undefined;
    }) => Effect.Effect<void, SidebarError>;
    readonly searchThreadMessages: (
      query: string,
      options?: {
        /** The shell's older-settled cut; set, the server also ranks the threads below it. */
        readonly olderSettledBefore?: string | undefined;
        readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
        /** The client's name for this machine, which the server's older settled ranking matches. */
        readonly environmentLabel?: string | undefined;
        /** Older settled titles only, as a thread link picker searches; no message matches. */
        readonly titlesOnly?: boolean | undefined;
      },
    ) => Effect.Effect<ThreadSearchResults, SidebarError>;
    /** A pull request's live summary from its host, as apps/web's linked pull request detail. */
    readonly pullRequestSummary: (
      ref: PullRequestRef,
    ) => Effect.Effect<PullRequestSummary, SidebarError>;
    readonly copyText: (text: string) => Effect.Effect<void, ClipboardWriteError>;
    /**
     * Copies `text` with T3's context fragment beside it, so pasting into a composer makes a chip,
     * as apps/web's copyThreadReference.
     */
    readonly copyWithContext: (
      text: string,
      fragment: string | null,
    ) => Effect.Effect<void, ClipboardWriteError>;
    readonly environmentInfo: Stream.Stream<SidebarEnvironmentInfo>;
    readonly createGuestShare: (
      threadId: ThreadId,
    ) => Effect.Effect<GuestShareLink, GuestShareCreateError | Environments.ClientError>;
    /** Threads whose guest link has not expired on the host's clock, used or not. */
    readonly guestShares: Effect.Effect<GuestShareListResult["shares"], SidebarError>;
    /** Ends the guest link the owner saw; a newer one on the thread stays open. */
    readonly closeGuestShare: (
      threadId: ThreadId,
      shareId: GuestShareId,
    ) => Effect.Effect<void, SidebarError>;
    readonly turnThreadIntoProject: (threadId: ThreadId) => Effect.Effect<ProjectId, SidebarError>;
    /** Moves the thread's next turns to another project, folder, or an empty folder. */
    readonly moveThreadWorkspace: (input: {
      readonly threadId: ThreadId;
      readonly target: ThreadWorkspaceDestination;
    }) => Effect.Effect<void, ThreadWorkspaceMoveError | Environments.ClientError>;
    /** Whether `path` is a folder on this machine now. */
    readonly isDirectory: (path: string) => Effect.Effect<boolean, SidebarError>;
    readonly loadOlderSettled: (input: {
      readonly before: { readonly settledAt: string; readonly threadId?: ThreadId | undefined };
      readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      /** Delegating environments whose tasks the page lists and counts too. */
      readonly delegatedFrom?: ReadonlyArray<EnvironmentId> | undefined;
      readonly limit: number;
    }) => Effect.Effect<OlderSettledPage, SidebarError>;
    readonly searchFiles: (input: {
      readonly cwd: string;
      readonly query: string;
    }) => Effect.Effect<ReadonlyArray<FileMatch>, SidebarError>;
    readonly searchContents: (
      input: {
        readonly cwd: string;
        readonly query: string;
      } & ContentSearchOptions,
    ) => Effect.Effect<ContentSearchResult, SidebarError>;
    /**
     * apps/web's delete check: null when another thread, or a failed read, keeps the worktree.
     * Threads in `deleted` (already deleted in the same batch) do not count.
     */
    readonly orphanedWorktree: (
      threadId: ThreadId,
      deleted?: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<OrphanedWorktree | null>;
    /**
     * Whether no thread but the deleted ones uses the worktree now; another can join it while the
     * delete is confirmed. A failed read keeps the worktree.
     */
    readonly worktreeStillOrphaned: (input: {
      readonly threadId: ThreadId;
      readonly path: string;
      readonly removedThreadIds: ReadonlyArray<ThreadId>;
      readonly archived?: boolean | undefined;
    }) => Effect.Effect<boolean>;
    /** Stops the thread's agent session when it has one; a failed stop does not block a delete. */
    readonly stopSessionBeforeDelete: (threadId: ThreadId) => Effect.Effect<void>;
    readonly removeWorktree: (input: {
      readonly cwd: string;
      readonly path: string;
    }) => Effect.Effect<void, SidebarError>;
    readonly refreshVcsStatus: (cwd: string) => Effect.Effect<void, SidebarError>;
  }
>()("@t3tools/web-effect/services/SidebarApi") {}

const newCommandId = Effect.sync(() => CommandId.make(SecureRandom.uuidV4Unsafe()));

const copyToClipboard = Effect.fn("SidebarApi.copyText")(function* (text: string) {
  yield* Effect.tryPromise({
    try: () => writeClipboardText(text),
    catch: (cause) => new ClipboardWriteError({ length: text.length, cause }),
  });
});

export const copyWithContext = Effect.fn("SidebarApi.copyWithContext")(function* (
  text: string,
  fragment: string | null,
) {
  if (fragment === null || typeof ClipboardItem === "undefined" || !focusedClipboard().write) {
    return yield* copyToClipboard(text);
  }
  const html = encodeComposerContextClipboardHtml(text, fragment);
  yield* Effect.tryPromise({
    try: () =>
      focusedClipboard().write([
        new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
          [COMPOSER_CONTEXT_CLIPBOARD_MIME]: new Blob([fragment], {
            type: COMPOSER_CONTEXT_CLIPBOARD_MIME,
          }),
        }),
      ]),
    catch: (cause) => new ClipboardWriteError({ length: text.length, cause }),
  }).pipe(
    // Browsers that refuse the custom flavor still take the HTML, which carries the fragment.
    Effect.catch(() =>
      Effect.tryPromise({
        try: () =>
          focusedClipboard().write([
            new ClipboardItem({
              "text/plain": new Blob([text], { type: "text/plain" }),
              "text/html": new Blob([html], { type: "text/html" }),
            }),
          ]),
        catch: (cause) => new ClipboardWriteError({ length: text.length, cause }),
      }),
    ),
  );
});

type ProjectMutation = Parameters<
  Effect.Success<T3Rpc.T3Rpc["Service"]["client"]>[typeof WS_METHODS.projectsMutate]
>[0];

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const queue = yield* ThreadCommandQueue.ThreadCommandQueue;
  const currentConfig = Stream.runHead(serverConfig.config).pipe(
    Effect.timeoutOption("2 seconds"),
    Effect.map((config) => Option.getOrNull(Option.flatten(config))),
  );
  // apps/web's archived delete: a fresh read, so a thread archived on another client keeps its
  // checkout. None when it fails, which keeps the worktree.
  const archivedSnapshot = rpc.client.pipe(
    Effect.flatMap((client) => client[ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]({})),
    Effect.option,
  );
  /** The thread's worktree when no thread outside `removed` uses it, by the shell and the server. */
  const unoccupiedWorktree = Effect.fn("SidebarApi.unoccupiedWorktree")(function* (
    threads: ReadonlyArray<{ readonly id: ThreadId; readonly worktreePath?: string | null }>,
    threadId: ThreadId,
    removed: ReadonlySet<ThreadId>,
    config: { readonly shellThreadFamilies?: boolean | undefined } | null,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
  ) {
    const path = getOrphanedWorktreePathForThread(threads, threadId, projects);
    // A shell that leaves idle subagents out cannot prove nobody else uses the worktree.
    if (path === null || config?.shellThreadFamilies !== true) return path;
    const occupants = yield* rpc.client.pipe(
      Effect.flatMap((client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]({ worktreePath: path }),
      ),
      Effect.option,
    );
    return Option.isSome(occupants) &&
      !occupants.value.threadIds.some((id) => id !== threadId && !removed.has(id))
      ? path
      : null;
  });
  // A thread's changes run in order after its earlier ones and show on its row at once, as in
  // apps/web; the operation mints the command id.
  const threadCommand = <E>(
    operation: SidebarRequestError["operation"],
    threadId: ThreadId,
    update: ThreadCommandQueue.ThreadShellUpdate | undefined,
    effect: Effect.Effect<
      { readonly sequence: number },
      E,
      EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
    >,
  ) =>
    Effect.flatMap(rpc.environmentId, (environmentId) => {
      const thread = { environmentId, threadId };
      const sent = queue.serial(thread, rpc.run(effect));
      return update === undefined ? sent : queue.optimistic(thread, update, sent);
    }).pipe(
      Effect.mapError((cause) => new SidebarRequestError({ operation, cause })),
      Effect.asVoid,
    );
  const mutateProject = Effect.fn("SidebarApi.mutateProject")(function* (
    operation: SidebarRequestError["operation"],
    build: (commandId: CommandId) => ProjectMutation,
  ) {
    const client = yield* rpc.client;
    const commandId = yield* newCommandId;
    return yield* client[WS_METHODS.projectsMutate](build(commandId)).pipe(
      Effect.mapError((cause) => new SidebarRequestError({ operation, cause })),
    );
  });

  return {
    reorderPinnedThread: ({ threadId, orderKey }) =>
      threadCommand(
        "reorderPinnedThread",
        threadId,
        ThreadShellUpdates.reorderPin({ orderKey }),
        Operations.reorderPinnedThread({ threadId, orderKey }),
      ),
    restoreUnsettledThread: ({ threadId, restoreUnsettledAt }) =>
      Effect.flatMap(rpc.environmentId, (environmentId) => {
        const thread = { environmentId, threadId };
        const input = { reason: "user" as const, restoreUnsettledAt };
        return queue.cancelQueued(
          thread,
          "settle",
          queue.optimistic(
            thread,
            ThreadShellUpdates.unsettle(input),
            queue.serial(thread, rpc.run(Operations.unsettleThread({ threadId, ...input }))),
          ),
        );
      }).pipe(
        Effect.mapError((cause) => new SidebarRequestError({ operation: "unsettleThread", cause })),
        Effect.asVoid,
      ),
    reorderActiveThread: ({ threadId, orderKey }) =>
      threadCommand(
        "reorderActiveThread",
        threadId,
        ThreadShellUpdates.reorderActive({ orderKey }),
        Operations.reorderActiveThread({ threadId, orderKey }),
      ),
    pinThreadAt: ({ threadId, orderKey }) => {
      const at = orderKey ? { orderKey } : {};
      return threadCommand(
        "pinThread",
        threadId,
        ThreadShellUpdates.pin(at),
        Operations.pinThread({ threadId, ...at }),
      );
    },
    setThreadAutoSettle: ({ threadId, enabled }) =>
      threadCommand(
        "setThreadAutoSettle",
        threadId,
        ThreadShellUpdates.setAutoSettle({ enabled }),
        Operations.setThreadAutoSettle({ threadId, enabled }),
      ),
    setThreadGroup: ({ threadId, group, expectedGroup }) =>
      threadCommand(
        "setThreadGroup",
        threadId,
        (thread) => ({ ...thread, group }),
        Operations.setThreadGroup({ threadId, group, expectedGroup }),
      ),
    visitThread: ({ threadId, visitedAt }) =>
      threadCommand(
        "visitThread",
        threadId,
        (thread) => ({ ...thread, lastVisitedAt: DateTime.makeUnsafe(visitedAt) }),
        Operations.visitThread({ threadId, visitedAt }),
      ),
    regenerateThreadTitle: (threadId) =>
      threadCommand(
        "regenerateThreadTitle",
        threadId,
        undefined,
        Operations.updateThreadMetadata({ threadId, regenerateTitle: true }),
      ),
    addProject: Effect.fn("SidebarApi.addProject")(function* ({ workspaceRoot, title }) {
      const project = yield* mutateProject("addProject", (commandId) => ({
        type: "project.create",
        commandId,
        projectId: ProjectId.make(SecureRandom.uuidV4Unsafe()),
        title: title.trim(),
        workspaceRoot: workspaceRoot.trim(),
      }));
      return project.id;
    }),
    cloneProject: Effect.fn("SidebarApi.cloneProject")(function* (input) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.projectCloneStart]({
        projectId: ProjectId.make(SecureRandom.uuidV4Unsafe()),
        title: input.title.trim(),
        createdAt: DateTime.formatIso(yield* DateTime.now),
        destinationPath: input.destinationPath.trim(),
        ...(input.remoteUrl ? { remoteUrl: input.remoteUrl } : {}),
        ...(input.provider ? { provider: SourceControlProviderKind.make(input.provider) } : {}),
        ...(input.repository ? { repository: input.repository } : {}),
      }).pipe(
        Effect.mapError((cause) => new SidebarRequestError({ operation: "cloneProject", cause })),
      );
      return result.projectId;
    }),
    updateProject: Effect.fn("SidebarApi.updateProject")(function* ({
      projectId,
      title,
      pinned,
      archived,
    }) {
      yield* mutateProject("updateProject", (commandId) => ({
        type: "project.update",
        commandId,
        projectId: projectId,
        ...(title !== undefined ? { title: title.trim() } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        ...(archived !== undefined ? { archived } : {}),
      }));
    }),
    searchThreadMessages: Effect.fn("SidebarApi.searchThreadMessages")(function* (
      query: string,
      options?: {
        readonly olderSettledBefore?: string | undefined;
        readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
        readonly environmentLabel?: string | undefined;
        readonly titlesOnly?: boolean | undefined;
      },
    ) {
      // A pasted wall of text searches by its start, cut between whole characters.
      const trimmed = normalizeThreadSearchQuery(query);
      const before = options?.olderSettledBefore;
      // The server needs a word of three or more letters to match messages.
      const searchMessages =
        options?.titlesOnly !== true && messageSearchTokens(trimmed).long.length > 0;
      if (trimmed.length < 2 || (!searchMessages && before === undefined)) {
        return { matches: [], threads: [] };
      }
      const client = yield* rpc.client;
      const result = yield* client[ORCHESTRATION_V2_WS_METHODS.searchThreads]({
        query: trimmed,
        limit: 20,
        ...(before === undefined
          ? {}
          : {
              olderSettledBefore: before,
              ...(options?.projectIds && options.projectIds.length > 0
                ? { projectIds: options.projectIds }
                : {}),
              ...(options?.environmentLabel === undefined
                ? {}
                : { environmentLabel: options.environmentLabel }),
              ...(searchMessages ? {} : { titlesOnly: true }),
            }),
      }).pipe(
        Effect.mapError(
          (cause) => new SidebarRequestError({ operation: "searchThreadMessages", cause }),
        ),
      );
      const environmentId = yield* rpc.environmentId;
      const found =
        result.threads === undefined || result.threads.length === 0
          ? null
          : projectShellSnapshot(environmentId, {
              schemaVersion: 1,
              snapshotSequence: result.snapshotSequence ?? 0,
              projects: [],
              threads: result.threads,
              archivedThreads: [],
            });
      const threads = found?.threads ?? [];
      // A link picker searches titles only and offers unlisted threads too; lists never see them.
      const unlisted =
        options?.titlesOnly === true && found !== null && (found.unlistedThreads ?? []).length > 0
          ? { unlistedThreads: found.unlistedThreads }
          : {};
      return {
        matches: result.matches.map((match) => ({
          thread: { environmentId, threadId: match.threadId },
          snippet: match.snippet,
          source: match.source,
          ...(match.messageId === undefined ? {} : { messageId: match.messageId }),
          ...(match.quality === undefined ? {} : { quality: match.quality }),
          ...(match.hits === undefined ? {} : { hits: match.hits }),
          messageCreatedAt: match.messageCreatedAt,
        })),
        threads,
        ...unlisted,
      };
    }),
    pullRequestSummary: Effect.fn("SidebarApi.pullRequestSummary")(function* (ref: PullRequestRef) {
      const client = yield* rpc.client;
      return yield* client[WS_METHODS.pullRequestsSummary](ref).pipe(
        Effect.mapError(
          (cause) => new SidebarRequestError({ operation: "pullRequestSummary", cause }),
        ),
      );
    }),
    copyText: copyToClipboard,
    copyWithContext,
    environmentInfo: serverConfig.config.pipe(
      ServerConfig.selectConfig(
        ["scratchWorkspaceRoot", "environment", "settings", "providers"],
        (config) => ({
          scratchWorkspaceRoot: config.scratchWorkspaceRoot ?? null,
          canTurnIntoProject: config.environment.capabilities.threadProjectFromScratch === true,
          threadWorkspaceMoves: config.environment.capabilities.threadWorkspaceMoves === true,
          guestSharing: config.settings.guestSharingEnabled === true,
          autoSettleOptOut: config.environment.capabilities.threadAutoSettleOptOut === true,
          serverVersion: config.environment.serverVersion,
          providers: config.providers.map((provider) => ({
            instanceId: provider.instanceId,
            driver: provider.driver as string,
            models: provider.models.map((model) => ({ slug: model.slug, name: model.name })),
          })),
        }),
      ),
      Stream.catch(() => Stream.make(DEFAULT_ENVIRONMENT_INFO)),
    ),
    createGuestShare: Effect.fn("SidebarApi.createGuestShare")(function* (threadId: ThreadId) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.guestShareCreate]({
        threadId: threadId,
      }).pipe(Effect.mapError((cause) => new GuestShareCreateError({ threadId, cause })));
      return {
        shareId: result.share.id,
        url: result.url,
        expiresAt: result.share.expiresAt,
        guestName: result.share.guestName,
      };
    }),
    guestShares: Effect.gen(function* () {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.guestShareList]({}).pipe(
        Effect.mapError(
          (cause) => new SidebarRequestError({ operation: "listGuestShares", cause }),
        ),
      );
      return result.shares;
    }),
    closeGuestShare: (threadId, shareId) =>
      threadCommand(
        "closeGuestShare",
        threadId,
        undefined,
        Operations.closeGuestShare({ threadId, shareId }),
      ),
    turnThreadIntoProject: Effect.fn("SidebarApi.turnThreadIntoProject")(function* (
      threadId: ThreadId,
    ) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.projectsCreateFromThread]({
        threadId: threadId,
      }).pipe(
        Effect.mapError(
          (cause) => new SidebarRequestError({ operation: "turnThreadIntoProject", cause }),
        ),
      );
      return result.projectId;
    }),
    moveThreadWorkspace: Effect.fn("SidebarApi.moveThreadWorkspace")(function* (input) {
      const client = yield* rpc.client;
      yield* client[WS_METHODS.threadsMoveWorkspace](input).pipe(
        Effect.mapError(
          (cause) => new ThreadWorkspaceMoveError({ threadId: input.threadId, cause }),
        ),
      );
    }),
    isDirectory: Effect.fn("SidebarApi.isDirectory")(function* (path: string) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.filesystemGetMetadata]({ paths: [path] }).pipe(
        Effect.mapError(
          (cause) => new SidebarRequestError({ operation: "checkWorkspaceFolder", cause }),
        ),
      );
      return result.entries[0]?.kind === "directory";
    }),
    loadOlderSettled: Effect.fn("SidebarApi.loadOlderSettled")(function* (input) {
      const client = yield* rpc.client;
      const page = yield* client[ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]({
        before: {
          settledAt: input.before.settledAt,
          ...(input.before.threadId ? { threadId: input.before.threadId } : {}),
        },
        ...(input.projectIds && input.projectIds.length > 0
          ? { projectIds: input.projectIds }
          : {}),
        ...(input.delegatedFrom && input.delegatedFrom.length > 0
          ? { delegatedFromEnvironmentIds: input.delegatedFrom }
          : {}),
        limit: Math.min(50, Math.max(0, input.limit)),
      }).pipe(
        Effect.mapError(
          (cause) => new SidebarRequestError({ operation: "loadOlderSettled", cause }),
        ),
      );
      const mapped = projectShellSnapshot(yield* rpc.environmentId, {
        schemaVersion: 1,
        snapshotSequence: page.snapshotSequence,
        projects: [],
        threads: page.threads,
        archivedThreads: [],
      });
      return {
        threads: mapped.threads,
        remaining: page.counts.reduce((sum, count) => sum + count.count, 0),
      };
    }),
    searchFiles: Effect.fn("SidebarApi.searchFiles")(function* ({ cwd, query }) {
      const trimmed = query.trim();
      if (trimmed.length === 0 || cwd.length === 0) return [];
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.projectsSearchEntries]({
        cwd,
        query: trimmed.slice(0, 256),
        limit: 30,
      }).pipe(
        Effect.mapError((cause) => new SidebarRequestError({ operation: "searchFiles", cause })),
      );
      return result.entries.map((entry) => ({ path: entry.path, kind: entry.kind }));
    }),
    searchContents: Effect.fn("SidebarApi.searchContents")(function* ({
      cwd,
      query,
      caseSensitive,
      wholeWord,
      useRegex,
    }) {
      const empty: ContentSearchResult = { matches: [], truncated: false, invalidRegex: false };
      if (query.trim().length === 0 || cwd.length === 0) return empty;
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.projectsSearchContents]({
        cwd,
        query,
        // apps/web's PROJECT_CONTENT_SEARCH_LIMIT.
        limit: 500,
        caseSensitive,
        wholeWord,
        useRegex,
      }).pipe(
        Effect.mapError((cause) => new SidebarRequestError({ operation: "searchContents", cause })),
      );
      return {
        matches: result.matches.map((match) => ({
          path: match.path,
          line: match.lineNumber,
          text: match.lineContent,
          ranges: match.matchRanges,
        })),
        truncated: result.truncated,
        invalidRegex: useRegex && result.regexFallbackError !== undefined,
      };
    }),
    orphanedWorktree: Effect.fn("SidebarApi.orphanedWorktree")(function* (
      threadId: ThreadId,
      deleted: ReadonlyArray<ThreadId> = [],
    ) {
      const environmentId = yield* rpc.environmentId;
      const snapshot = Option.flatten(yield* Stream.runHead(queue.snapshots(environmentId)));
      if (Option.isNone(snapshot)) return null;
      const live = snapshot.value;
      const liveThread = live.threads.find((entry) => entry.id === threadId);
      const archived = liveThread === undefined ? yield* archivedSnapshot : Option.none();
      if (liveThread === undefined && Option.isNone(archived)) return null;
      const liveIds = new Set(live.threads.map((entry) => entry.id));
      const threads = Option.match(archived, {
        onNone: () => live.threads,
        onSome: (value) => [
          ...live.threads,
          ...value.threads.filter((entry) => !liveIds.has(entry.id)),
        ],
      });
      const projects = Option.match(archived, {
        onNone: () => live.projects,
        onSome: (value) => [...live.projects, ...value.projects],
      });
      const thread = threads.find((entry) => entry.id === threadId);
      if (thread === undefined) return null;
      const config = yield* currentConfig;
      // A shell that leaves idle subagents out cannot list what the delete cascades to.
      const family =
        config?.shellThreadFamilies === true && thread.worktreePath !== null
          ? yield* rpc.client.pipe(
              Effect.flatMap((client) =>
                client[ORCHESTRATION_V2_WS_METHODS.getThreadFamily]({ threadId }),
              ),
              Effect.option,
            )
          : Option.none();
      const entries = Option.match(family, {
        onNone: () => threads,
        onSome: (value) => [...threads, ...value.threads],
      });
      const removed = threadDeletionCascade(entries, threadId, deleted);
      const project = projects.find((entry) => entry.id === thread.projectId);
      if (project === undefined || isScratchProject(project, config?.scratchWorkspaceRoot)) {
        return null;
      }
      const path = yield* unoccupiedWorktree(
        threads.filter((entry) => entry.id === threadId || !removed.has(entry.id)),
        threadId,
        removed,
        config,
        projects,
      );
      if (path === null) return null;
      return {
        path,
        projectCwd: project.workspaceRoot,
        removedByServer:
          config !== null &&
          resolveWorktreeCleanup(config.settings, thread.projectId).worktreeOnDelete,
        removedThreadIds: [...removed],
        ...(liveThread === undefined ? { archived: true } : {}),
      };
    }),
    worktreeStillOrphaned: Effect.fn("SidebarApi.worktreeStillOrphaned")(function* ({
      threadId,
      path,
      removedThreadIds,
      archived,
    }) {
      const environmentId = yield* rpc.environmentId;
      const snapshot = Option.flatten(yield* Stream.runHead(queue.snapshots(environmentId)));
      const archive = archived === true ? yield* archivedSnapshot : Option.none();
      if (archived === true && Option.isNone(archive)) return false;
      const removed = new Set(removedThreadIds);
      const survivors = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.filter((entry) => entry.id !== threadId && !removed.has(entry.id));
      const others = [
        ...Option.match(snapshot, {
          onNone: () => [],
          onSome: ({ threads }) => survivors(threads),
        }),
        ...Option.match(archive, { onNone: () => [], onSome: ({ threads }) => survivors(threads) }),
      ];
      const still = yield* unoccupiedWorktree(
        [{ id: threadId, worktreePath: path }, ...others],
        threadId,
        removed,
        yield* currentConfig,
        [
          ...Option.match(snapshot, { onNone: () => [], onSome: ({ projects }) => projects }),
          ...Option.match(archive, { onNone: () => [], onSome: ({ projects }) => projects }),
        ],
      );
      return still !== null;
    }),
    stopSessionBeforeDelete: Effect.fn("SidebarApi.stopSessionBeforeDelete")(function* (
      threadId: ThreadId,
    ) {
      const environmentId = yield* rpc.environmentId;
      const snapshot = Option.flatten(yield* Stream.runHead(queue.snapshots(environmentId)));
      const thread = Option.isSome(snapshot)
        ? snapshot.value.threads.find((entry) => entry.id === threadId)
        : undefined;
      if (thread === undefined || scopeThreadShell(environmentId, thread).runtime === null) return;
      yield* rpc.run(Operations.stopThreadSession({ threadId })).pipe(Effect.ignore);
    }),
    removeWorktree: Effect.fn("SidebarApi.removeWorktree")(function* ({ cwd, path }) {
      const client = yield* rpc.client;
      yield* client[WS_METHODS.vcsRemoveWorktree]({ cwd, path, force: true }).pipe(
        Effect.mapError((cause) => new SidebarRequestError({ operation: "removeWorktree", cause })),
      );
    }),
    refreshVcsStatus: Effect.fn("SidebarApi.refreshVcsStatus")(function* (cwd: string) {
      const client = yield* rpc.client;
      yield* client[WS_METHODS.vcsRefreshStatus]({ cwd, omitResult: true }).pipe(
        Effect.mapError(
          (cause) => new SidebarRequestError({ operation: "refreshVcsStatus", cause }),
        ),
      );
    }),
  } satisfies SidebarApi["Service"];
});

export const layer = Layer.effect(SidebarApi, make);
