import {
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  THREAD_SEARCH_QUERY_MAX_LENGTH,
  ProjectId,
  type ProviderInstanceId,
  SourceControlProviderKind,
  type ScopedThreadRef,
  ThreadId,
  type ThreadWorkspaceDestination,
  WS_METHODS,
} from "@t3tools/contracts";
import type { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import * as Operations from "@t3tools/client-runtime/operations";
import { ThreadCommandQueue, ThreadShellUpdates } from "@t3tools/client-runtime/state/threads";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { DEV_REPLAY_PROVIDER, projectShellSnapshot, type ThreadItem } from "../model.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Server from "./T3Server.ts";

import type * as Environments from "./Environments.ts";
import * as T3Rpc from "./T3Rpc.ts";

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
}

export interface ThreadMessageMatch {
  readonly thread: ScopedThreadRef;
  readonly snippet: string;
  /** Who wrote the matching message: the user, or the agent. */
  readonly source: "user" | "assistant";
}

/** Message matches, plus the older settled threads the shell left out whose titles or messages match. */
export interface ThreadSearchResults {
  readonly matches: ReadonlyArray<ThreadMessageMatch>;
  readonly threads: ReadonlyArray<ThreadItem>;
}

/* oxlint-disable t3code/no-untranslated-copy -- the UI has always shown these in English, followed by the server's own error */
const SIDEBAR_FAILURES = {
  reorderPinnedThread: "Reorder pinned threads failed",
  unsettleThread: "Unsettle thread failed",
  reorderActiveThread: "Reorder active threads failed",
  pinThread: "Pin thread failed",
  setThreadAutoSettle: "Update auto-settle failed",
  regenerateThreadTitle: "Regenerate title failed",
  addProject: "Add project failed",
  cloneProject: "Clone failed",
  updateProject: "Update project failed",
  removeProject: "Remove project failed",
  searchThreadMessages: "Search failed",
  closeGuestShare: "Stop sharing failed",
  turnThreadIntoProject: "Could not turn thread into a project",
  checkWorkspaceFolder: "Could not check the workspace folder",
  loadOlderSettled: "Could not load older threads",
  searchFiles: "File search failed",
  searchContents: "Content search failed",
} as const;
/* oxlint-enable t3code/no-untranslated-copy */

class SidebarRequestError extends Schema.TaggedError<SidebarRequestError>()("SidebarRequestError", {
  operation: Schema.Literals([
    "reorderPinnedThread",
    "unsettleThread",
    "reorderActiveThread",
    "pinThread",
    "setThreadAutoSettle",
    "regenerateThreadTitle",
    "addProject",
    "cloneProject",
    "updateProject",
    "removeProject",
    "searchThreadMessages",
    "closeGuestShare",
    "turnThreadIntoProject",
    "checkWorkspaceFolder",
    "loadOlderSettled",
    "searchFiles",
    "searchContents",
  ]),
  cause: Schema.Defect(),
}) {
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

export type SidebarError = SidebarRequestError | Environments.ClientError;

/** What the UI shows for a failure, worded as the sidebar always has. */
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
    readonly regenerateThreadTitle: (threadId: ThreadId) => Effect.Effect<void, SidebarError>;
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
    readonly removeProject: (projectId: ProjectId) => Effect.Effect<void, SidebarError>;
    readonly searchThreadMessages: (
      query: string,
      options?: {
        /** The shell's older-settled cut; set, the server also ranks the threads below it. */
        readonly olderSettledBefore?: string | undefined;
        readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      },
    ) => Effect.Effect<ThreadSearchResults, SidebarError>;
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
    readonly closeGuestShare: (threadId: ThreadId) => Effect.Effect<void, SidebarError>;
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
      readonly limit: number;
    }) => Effect.Effect<OlderSettledPage, SidebarError>;
    readonly searchFiles: (input: {
      readonly cwd: string;
      readonly query: string;
    }) => Effect.Effect<ReadonlyArray<FileMatch>, SidebarError>;
    readonly searchContents: (input: {
      readonly cwd: string;
      readonly query: string;
    }) => Effect.Effect<ReadonlyArray<ContentMatch>, SidebarError>;
  }
>()("@t3tools/web-effect/services/SidebarApi") {}

const newCommandId = Effect.sync(() => CommandId.make(SecureRandom.uuidV4Unsafe()));

const copyToClipboard = Effect.fn("SidebarApi.copyText")(function* (text: string) {
  yield* Effect.tryPromise({
    try: () => navigator.clipboard.writeText(text),
    catch: (cause) => new ClipboardWriteError({ length: text.length, cause }),
  });
});

const copyWithContext = Effect.fn("SidebarApi.copyWithContext")(function* (
  text: string,
  fragment: string | null,
) {
  if (fragment === null || typeof ClipboardItem === "undefined" || !navigator.clipboard.write) {
    return yield* copyToClipboard(text);
  }
  const html = encodeComposerContextClipboardHtml(text, fragment);
  yield* Effect.tryPromise({
    try: () =>
      navigator.clipboard.write([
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
          navigator.clipboard.write([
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
    removeProject: Effect.fn("SidebarApi.removeProject")(function* (projectId: ProjectId) {
      yield* mutateProject("removeProject", (commandId) => ({
        type: "project.delete",
        commandId,
        projectId: projectId,
      }));
    }),
    searchThreadMessages: Effect.fn("SidebarApi.searchThreadMessages")(function* (
      query: string,
      options?: {
        readonly olderSettledBefore?: string | undefined;
        readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      },
    ) {
      const trimmed = query.trim().slice(0, THREAD_SEARCH_QUERY_MAX_LENGTH);
      const before = options?.olderSettledBefore;
      // The server needs a word of three or more letters to match messages.
      const searchMessages = messageSearchTokens(trimmed).long.length > 0;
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
              ...(searchMessages ? {} : { titlesOnly: true }),
            }),
      }).pipe(
        Effect.mapError(
          (cause) => new SidebarRequestError({ operation: "searchThreadMessages", cause }),
        ),
      );
      const environmentId = yield* rpc.environmentId;
      const threads =
        result.threads === undefined || result.threads.length === 0
          ? []
          : projectShellSnapshot(environmentId, {
              schemaVersion: 1,
              snapshotSequence: result.snapshotSequence ?? 0,
              projects: [],
              threads: result.threads,
              archivedThreads: [],
            }).threads;
      return {
        matches: result.matches.map((match) => ({
          thread: { environmentId, threadId: match.threadId },
          snippet: match.snippet,
          source: match.source,
        })),
        threads,
      };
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
        url: result.url,
        expiresAt: result.share.expiresAt,
        guestName: result.share.guestName,
      };
    }),
    closeGuestShare: (threadId) =>
      threadCommand(
        "closeGuestShare",
        threadId,
        undefined,
        Operations.closeGuestShare({ threadId }),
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
    searchContents: Effect.fn("SidebarApi.searchContents")(function* ({ cwd, query }) {
      if (query.trim().length === 0 || cwd.length === 0) return [];
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.projectsSearchContents]({
        cwd,
        query: query.slice(0, 500),
        limit: 50,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      }).pipe(
        Effect.mapError((cause) => new SidebarRequestError({ operation: "searchContents", cause })),
      );
      return result.matches.map((match) => ({
        path: match.path,
        line: match.lineNumber,
        text: match.lineContent,
      }));
    }),
  } satisfies SidebarApi["Service"];
});

export const layer = Layer.effect(SidebarApi, make);

const memoryNoop = Effect.fn("SidebarApiMemory.noop")(function* (_input: unknown) {});

/** Memory mode keeps no server state for these operations. */
/** Tests: the memory sidebar service, reporting each project update to `onUpdateProject`. */
export const makeMemory = (
  onUpdateProject: (input: Parameters<SidebarApi["Service"]["updateProject"]>[0]) => void,
) =>
  Layer.effect(
    SidebarApi,
    Effect.map(Effect.service(SidebarApi), (memory) =>
      SidebarApi.of({
        ...memory,
        updateProject: Effect.fn("SidebarApiMemory.updateProject")(function* (input) {
          yield* Effect.sync(() => onUpdateProject(input));
        }),
      }),
    ),
  ).pipe(Layer.provide(layerMemory));

export const layerMemory = Layer.succeed(SidebarApi, {
  reorderPinnedThread: memoryNoop,
  reorderActiveThread: memoryNoop,
  // The undo's ordering lives on the server; memory mode un-settles through the memory T3Server.
  restoreUnsettledThread: Effect.fn("SidebarApiMemory.restoreUnsettledThread")(function* ({
    threadId,
  }: {
    readonly threadId: ThreadId;
  }) {
    const server = yield* Effect.serviceOption(T3Server.T3Server);
    if (Option.isNone(server)) return;
    yield* server.value
      .unsettleThread(threadId)
      .pipe(
        Effect.mapError((cause) => new SidebarRequestError({ operation: "unsettleThread", cause })),
      );
  }),
  pinThreadAt: memoryNoop,
  setThreadAutoSettle: memoryNoop,
  regenerateThreadTitle: memoryNoop,
  addProject: Effect.fn("SidebarApiMemory.addProject")(function* ({ title }) {
    yield* Effect.void;
    // The memory server mints the new project's id.
    return ProjectId.make(`project-${title}`);
  }),
  cloneProject: Effect.fn("SidebarApiMemory.cloneProject")(function* (input: { title: string }) {
    yield* Effect.void;
    return ProjectId.make(`project-${input.title}`);
  }),
  updateProject: memoryNoop,
  removeProject: memoryNoop,
  searchThreadMessages: Effect.fn("SidebarApiMemory.searchThreadMessages")(function* (
    _query: string,
  ) {
    yield* Effect.void;
    return { matches: [], threads: [] } satisfies ThreadSearchResults;
  }),
  copyText: memoryNoop,
  copyWithContext: memoryNoop,
  environmentInfo: Stream.make({
    ...DEFAULT_ENVIRONMENT_INFO,
    guestSharing: true,
    providers: [
      {
        instanceId: DEV_REPLAY_PROVIDER,
        driver: "acpRegistry",
        models: [{ slug: "showcase", name: "Showcase" }],
      },
    ],
  }),
  createGuestShare: Effect.fn("SidebarApiMemory.createGuestShare")(function* (threadId: ThreadId) {
    yield* Effect.void;
    return {
      url: `https://guest.example/share/${threadId}`,
      expiresAt: "2030-01-01T00:00:00.000Z",
      guestName: null,
    };
  }),
  closeGuestShare: memoryNoop,
  turnThreadIntoProject: Effect.fn("SidebarApiMemory.turnThreadIntoProject")(function* (
    threadId: ThreadId,
  ) {
    yield* Effect.void;
    // The memory server mints the new project's id.
    return ProjectId.make(`project-${threadId}`);
  }),
  moveThreadWorkspace: memoryNoop,
  // Memory mode has no folders on disk.
  isDirectory: Effect.fn("SidebarApiMemory.isDirectory")(function* (_path: string) {
    yield* Effect.void;
    return false;
  }),
  loadOlderSettled: Effect.fn("SidebarApiMemory.loadOlderSettled")(function* (_input: unknown) {
    yield* Effect.void;
    return { threads: [], remaining: 0 } as OlderSettledPage;
  }),
  searchFiles: Effect.fn("SidebarApiMemory.searchFiles")(function* (_input: unknown) {
    yield* Effect.void;
    return [] as ReadonlyArray<FileMatch>;
  }),
  searchContents: Effect.fn("SidebarApiMemory.searchContents")(function* (_input: unknown) {
    yield* Effect.void;
    return [] as ReadonlyArray<ContentMatch>;
  }),
});
