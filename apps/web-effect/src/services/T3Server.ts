import type {
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
} from "@t3tools/contracts/sourceControl";
import type { VcsCreateWorktreeInput } from "@t3tools/contracts/git";
import type { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import * as Operations from "@t3tools/client-runtime/operations";
import {
  EnvironmentThreads,
  ThreadCommandQueue,
  ThreadShellUpdates,
} from "@t3tools/client-runtime/state/threads";
import {
  type EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type ProviderApprovalDecision,
  type RuntimeMode,
  type UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type TerminalWriteInput } from "@t3tools/contracts/terminal";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { mSource, msg } from "gt-i18n";
import { nextCommandId, nextMessageId, nextThreadId } from "../lib/clientIds.ts";
import {
  type QuestionAnswers,
  type QuestionAttachments,
  extractModelOptions,
  extractServerSummary,
  makeShellProjector,
  withoutThreadGroups,
  projectThreadDetail,
  type ProjectFileEntry,
  type ProviderModelOption,
  type ServerSummary,
  type ShellState,
  type ThreadDetail,
  type UploadedAttachment,
  type VcsRefItem,
} from "../model.ts";
import { PageLocation } from "./connection/platform.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as ThreadVisits from "@t3tools/client-runtime/state/thread-visits";
import type * as Environments from "./Environments.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { DesktopBridgeRef } from "../lib/desktop.ts";

export type AuthCheckResult =
  /** `pairedFromUrl`: a `?token=` in the URL paired this browser; the caller drops it via the Router. */
  | { readonly _tag: "Authenticated"; readonly pairedFromUrl: boolean }
  | {
      readonly _tag: "NeedsPairing";
      readonly reason: string;
      /** Why the URL's pairing token failed, for the pairing form, as apps/web's `/pair`. */
      readonly pairingError?: string;
    };

export interface ServerConfigSnapshot {
  readonly models: ReadonlyArray<ProviderModelOption>;
  readonly summary: ServerSummary;
}

/* oxlint-disable t3code/no-untranslated-copy -- the UI has always shown these in English, followed by the server's own error */
const T3_SERVER_FAILURES = {
  pairing: "Pairing failed",
  threadStream: "Thread stream error",
  createThread: "Create thread failed",
  sendMessage: "Send message failed",
  prepareUpload: "Prepare upload failed",
  upload: "Upload failed",
  stopThread: "Stop thread failed",
  settleThread: "Settle thread failed",
  unsettleThread: "Unsettle thread failed",
  archiveThread: "Archive thread failed",
  restoreThread: "Restore thread failed",
  pinThread: "Pin thread failed",
  snoozeThread: "Snooze thread failed",
  unsnoozeThread: "Unsnooze thread failed",
  markUnread: "Mark unread failed",
  forkThread: "Fork thread failed",
  deleteThread: "Delete thread failed",
  renameThread: "Rename thread failed",
  setThreadBranch: "Set thread branch failed",
  setModel: "Set model failed",
  setInteractionMode: "Set interaction mode failed",
  setRuntimeMode: "Set runtime mode failed",
  approvalResponse: "Approval response failed",
  questionResponse: "Question response failed",
  dismissQuestion: "Dismiss question failed",
  gitStatus: "Git status failed",
  listBranches: "List branches failed",
  switchBranch: "Switch branch failed",
  createBranch: "Create branch failed",
  createWorktree: "Create worktree failed",
  diffPreview: "Diff preview failed",
  terminalWrite: "Terminal write failed",
  fileSearch: "File search failed",
  createProject: "Create project failed",
  publishRepository: "Publish repository failed",
  gitPull: "Git pull failed",
  gitAction: "Git action failed",
  openInEditor: "Open in editor failed",
} as const;
/* oxlint-enable t3code/no-untranslated-copy */

export class T3ServerRequestError extends Schema.TaggedError<T3ServerRequestError>()(
  "T3ServerRequestError",
  {
    operation: Schema.Literals([
      "pairing",
      "threadStream",
      "createThread",
      "sendMessage",
      "prepareUpload",
      "upload",
      "stopThread",
      "settleThread",
      "unsettleThread",
      "archiveThread",
      "restoreThread",
      "pinThread",
      "snoozeThread",
      "unsnoozeThread",
      "markUnread",
      "forkThread",
      "deleteThread",
      "renameThread",
      "setThreadBranch",
      "setModel",
      "setInteractionMode",
      "setRuntimeMode",
      "approvalResponse",
      "questionResponse",
      "dismissQuestion",
      "gitStatus",
      "listBranches",
      "switchBranch",
      "createBranch",
      "createWorktree",
      "diffPreview",
      "terminalWrite",
      "fileSearch",
      "createProject",
      "publishRepository",
      "gitPull",
      "gitAction",
      "openInEditor",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return T3_SERVER_FAILURES[this.operation];
  }
}

export type T3ServerError = T3ServerRequestError | Environments.ClientError;

const isT3ServerRequestError = Schema.is(T3ServerRequestError);

/** What the UI shows for a failure: the operation, then the server's error as it stringifies. */
export const t3ServerErrorText = (error: { readonly _tag: string; readonly message: string }) =>
  isT3ServerRequestError(error) ? `${error.message}: ${String(error.cause)}` : error.message;

/** What failed under a request error, else the error itself. */
export const t3ServerErrorCause = (error: { readonly _tag: string; readonly message: string }) =>
  isT3ServerRequestError(error) ? error.cause : error;

/** An uploaded attachment as the wire's, keeping a source only of its own kind. */
const chatAttachmentOf = (attachment: UploadedAttachment): UserInputAttachments[string][number] => {
  const fields = {
    id: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  };
  const source = attachment.source;
  return attachment.type === "image"
    ? {
        type: "image",
        ...fields,
        ...(source !== undefined && "kind" in source ? { source } : {}),
      }
    : {
        type: "file",
        ...fields,
        ...(source !== undefined && "_tag" in source ? { source } : {}),
      };
};

export class T3Server extends Context.Service<
  T3Server,
  {
    readonly checkAuth: Effect.Effect<AuthCheckResult>;
    readonly shellStream: Stream.Stream<ShellState>;
    /**
     * apps/web's ThreadVisitWatermark: while this runs, the thread counts as viewed (one open,
     * then throttled visits as it updates), recorded only while the page is visible and focused.
     */
    readonly trackThreadVisit: (thread: ScopedThreadRef) => Stream.Stream<never>;
    readonly configStream: Stream.Stream<ServerConfigSnapshot>;
    readonly threadStream: (
      threadId: ThreadId,
    ) => Stream.Stream<ThreadDetail, T3ServerRequestError>;
    readonly createThread: (input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly provider: ProviderInstanceId;
      readonly model: string;
      readonly interactionMode?: "default" | "plan" | undefined;
      readonly runtimeMode?: RuntimeMode | undefined;
    }) => Effect.Effect<ThreadId, T3ServerError>;
    readonly sendMessage: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
      readonly provider: ProviderInstanceId;
      readonly model: string;
      readonly attachments?: ReadonlyArray<UploadedAttachment> | undefined;
    }) => Effect.Effect<void, T3ServerError>;
    readonly uploadAttachment: (input: {
      readonly name: string;
      readonly mimeType: string;
      readonly bytes: Uint8Array;
    }) => Effect.Effect<UploadedAttachment, T3ServerError>;
    readonly stopThread: (threadId: ThreadId) => Effect.Effect<void, T3ServerError>;
    readonly settleThread: (threadId: ThreadId) => Effect.Effect<void, T3ServerError>;
    readonly unsettleThread: (threadId: ThreadId) => Effect.Effect<void, T3ServerError>;
    readonly archiveThread: (threadId: ThreadId) => Effect.Effect<void, T3ServerError>;
    readonly unarchiveThread: (threadId: ThreadId) => Effect.Effect<void, T3ServerError>;
    readonly setPinnedThread: (input: {
      readonly threadId: ThreadId;
      readonly pinned: boolean;
    }) => Effect.Effect<void, T3ServerError>;
    readonly snoozeThread: (input: {
      readonly threadId: ThreadId;
      readonly durationHours?: number;
    }) => Effect.Effect<void, T3ServerError>;
    readonly unsnoozeThread: (threadId: ThreadId) => Effect.Effect<void, T3ServerError>;
    readonly markThreadUnread: (threadId: ThreadId) => Effect.Effect<void, T3ServerError>;
    readonly forkThread: (sourceThreadId: ThreadId) => Effect.Effect<ThreadId, T3ServerError>;
    readonly deleteThread: (threadId: ThreadId) => Effect.Effect<void, T3ServerError>;
    readonly renameThread: (input: {
      readonly threadId: ThreadId;
      readonly title: string;
    }) => Effect.Effect<void, T3ServerError>;
    /** apps/web's branch follower: the thread records a branch its folder moved to. */
    readonly setThreadBranch: (input: {
      readonly threadId: ThreadId;
      readonly branch: string;
    }) => Effect.Effect<void, T3ServerError>;
    readonly setModelSelection: (input: {
      readonly threadId: ThreadId;
      readonly provider: ProviderInstanceId;
      readonly model: string;
    }) => Effect.Effect<void, T3ServerError>;
    readonly setInteractionMode: (input: {
      readonly threadId: ThreadId;
      readonly interactionMode: "default" | "plan";
    }) => Effect.Effect<void, T3ServerError>;
    readonly setRuntimeMode: (input: {
      readonly threadId: ThreadId;
      readonly runtimeMode: RuntimeMode;
    }) => Effect.Effect<void, T3ServerError>;
    readonly respondApproval: (input: {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly decision: ProviderApprovalDecision;
    }) => Effect.Effect<void, T3ServerError>;
    readonly respondUserInput: (input: {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly answers: QuestionAnswers;
      /** Files given with each answer, by question id. */
      readonly attachmentsByQuestionId?: QuestionAttachments | undefined;
      /** The model a message-mode answer starts its turn on, when not the thread's. */
      readonly modelSelection?: ModelSelection | undefined;
    }) => Effect.Effect<void, T3ServerError>;
    readonly dismissUserInput: (input: {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
    }) => Effect.Effect<void, T3ServerError>;
    readonly listVcsRefs: (cwd: string) => Effect.Effect<ReadonlyArray<VcsRefItem>, T3ServerError>;
    readonly switchVcsRef: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<void, T3ServerError>;
    readonly createVcsRef: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<void, T3ServerError>;
    /** apps/web's createWorktreeAhead: a worktree held for the next new thread from `refName`. */
    readonly createVcsWorktreeAhead: (
      input: VcsCreateWorktreeInput,
    ) => Effect.Effect<void, T3ServerError>;
    readonly terminalWrite: (input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
      readonly data: string;
      /** A split write's place in its sequence (`plainWrite` or `bracketedPaste`). */
      readonly framing?: Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">;
    }) => Effect.Effect<void, T3ServerError>;
    readonly searchProjectEntries: (input: {
      readonly cwd: string;
      readonly query: string;
    }) => Effect.Effect<ReadonlyArray<ProjectFileEntry>, T3ServerError>;
    readonly createNewProject: (name: string) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly workspaceRoot: string;
        /** Why the project has no first commit, when Git could not make one. */
        readonly commitError: string | null;
      },
      T3ServerError
    >;
    /** Makes a repository on a source control host from a folder, and pushes it there. */
    readonly publishRepository: (
      input: SourceControlPublishRepositoryInput,
    ) => Effect.Effect<SourceControlPublishRepositoryResult, T3ServerError>;
    readonly openInEditor: (input: {
      readonly cwd: string;
      readonly editor: "cursor" | "vscode" | "zed";
    }) => Effect.Effect<void, T3ServerError>;
  }
>()("@t3tools/web-effect/services/T3Server") {}

const SessionResponseSchema = Schema.Struct({
  authenticated: Schema.optional(Schema.Boolean),
});

const pairingTokenOf = (href: string) => {
  const url = new URL(href);
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
  const token = (url.searchParams.get("token") ?? hashParams.get("token"))?.trim() ?? "";
  return token.length > 0 ? Option.some(token) : Option.none<string>();
};

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const queue = yield* ThreadCommandQueue.ThreadCommandQueue;
  const threads = yield* EnvironmentThreads.EnvironmentThreads;
  const visits = yield* ThreadVisits.ThreadVisits;
  const page = yield* PageLocation;
  const http = rpc.http;
  const signedHttp = rpc.signedHttp;
  const getClient = rpc.client;

  const postBrowserSession = Effect.fn("T3Server.postBrowserSession")(function* (
    credential: string,
  ) {
    const request = HttpClientRequest.post("/api/auth/browser-session").pipe(
      HttpClientRequest.bodyJsonUnsafe({ credential: credential.trim() }),
    );
    yield* http.execute(request).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "pairing", cause })),
      Effect.asVoid,
    );
  });

  const checkAuth: Effect.Effect<AuthCheckResult> = Effect.gen(function* () {
    // The desktop authorizes its shell with a bearer on every connection; there is no pairing.
    if ((yield* DesktopBridgeRef) !== undefined) {
      return { _tag: "Authenticated", pairedFromUrl: false } as const;
    }
    const maybeToken = pairingTokenOf(yield* page.href);
    if (Option.isSome(maybeToken)) {
      const failure = yield* postBrowserSession(maybeToken.value).pipe(
        Effect.as(null),
        Effect.catchTags({
          T3ServerRequestError: (error) =>
            Effect.succeed(
              HttpClientError.isHttpClientError(error.cause) && error.cause.response?.status === 401
                ? msg("Invalid pairing token. Check the token and try again.")
                : msg("Authentication failed."),
            ),
        }),
      );
      if (failure === null) {
        return { _tag: "Authenticated", pairedFromUrl: true } as const;
      }
      return { _tag: "NeedsPairing", reason: msg("Not authenticated"), pairingError: failure };
    }
    const session = yield* http.execute(HttpClientRequest.get("/api/auth/session")).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(SessionResponseSchema)),
      Effect.map((body) =>
        body.authenticated === true
          ? ({ _tag: "Authenticated", pairedFromUrl: false } as const)
          : ({ _tag: "NeedsPairing", reason: msg("Session requires pairing") } as const),
      ),
      Effect.orElseSucceed(
        () => ({ _tag: "NeedsPairing", reason: msg("Not authenticated") }) as const,
      ),
    );
    return session;
  });

  // client-runtime's shell sync (HTTP snapshot, then the socket from its cursor), shared with
  // every other reader of this environment's shell, with this client's changes not yet in it.
  const shellStream: Stream.Stream<ShellState> = Stream.unwrap(
    Effect.map(rpc.environmentId, (environmentId) => {
      const project = makeShellProjector(environmentId);
      // Off until the config loads, as client-runtime's threadGroupsEnabledAtom.
      const groupsEnabled = Stream.concat(
        Stream.make(false),
        serverConfig.config.pipe(
          Stream.map((config) => config.settings.threadGroupsEnabled === true),
        ),
      ).pipe(Stream.changes);
      return Stream.zipLatestAll(
        queue
          .snapshots(environmentId)
          .pipe(Stream.filterMap((snapshot) => Result.fromOption(snapshot, () => undefined))),
        groupsEnabled,
        // apps/web's hiddenThreadKeysAtom: off, the filter costs a shell push nothing.
        serverConfig.config.pipe(ServerConfig.hiddenThreadTagChanges),
      ).pipe(
        Stream.map(([snapshot, enabled, hiddenTags]) =>
          project(enabled ? snapshot : withoutThreadGroups(snapshot), hiddenTags),
        ),
      );
    }),
  );

  const configStream: Stream.Stream<ServerConfigSnapshot> = serverConfig.config.pipe(
    // Settings' hidden models and model order shape the models too.
    Stream.changesWith(
      (a, b) =>
        a.providers === b.providers &&
        a.settings.providerModelPreferences === b.settings.providerModelPreferences,
    ),
    Stream.map((config) => ({
      models: extractModelOptions(config),
      summary: extractServerSummary(config),
    })),
  );

  // client-runtime's thread sync, whose resume cache keeps a recently open thread for its return.
  const threadStream = (threadId: ThreadId): Stream.Stream<ThreadDetail, T3ServerRequestError> =>
    Stream.unwrap(
      Effect.map(rpc.environmentId, (environmentId) =>
        threads.changes({ environmentId, threadId }).pipe(
          Stream.filterMap((state) => Result.fromOption(state.data, () => undefined)),
          Stream.changes,
          Stream.map((projection) => projectThreadDetail(projection)),
        ),
      ),
    );

  // A thread's changes run in the order they were made, as apps/web's thread commands do.
  const inThreadOrder =
    (threadId: ThreadId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.flatMap(rpc.environmentId, (environmentId) =>
        queue.serial({ environmentId, threadId }, effect),
      );

  // Thread changes are client-runtime's operations, run in this environment as apps/web sends
  // them; the operation mints the command id. An `update` shows on the thread's row at once.
  const command =
    (
      operation: T3ServerRequestError["operation"],
      threadId: ThreadId,
      update?: ThreadCommandQueue.ThreadShellUpdate,
    ) =>
    <E>(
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
        Effect.mapError((cause) => new T3ServerRequestError({ operation, cause })),
        Effect.asVoid,
      );

  // Settle, snooze and their undos send at once: while the environment is unreachable,
  // client-runtime keeps them on the device and sends them when it is back, as apps/web does.
  const triage = <OE, A, E>(
    operation: T3ServerRequestError["operation"],
    threadId: ThreadId,
    around: (
      thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
      sent: Effect.Effect<{ readonly sequence: number }, OE | Environments.ClientError>,
    ) => Effect.Effect<A, E>,
    effect: Effect.Effect<
      { readonly sequence: number },
      OE,
      EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
    >,
  ) =>
    Effect.flatMap(rpc.environmentId, (environmentId) => {
      const thread = { environmentId, threadId };
      return around(thread, queue.serial(thread, rpc.tryRun(effect)));
    }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation, cause })),
      Effect.asVoid,
    );

  const createThread = Effect.fn("T3Server.createThread")(function* (input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly provider: ProviderInstanceId;
    readonly model: string;
    readonly interactionMode?: "default" | "plan" | undefined;
    readonly runtimeMode?: RuntimeMode | undefined;
  }) {
    const threadId = yield* nextThreadId;
    yield* command(
      "createThread",
      threadId,
    )(
      Operations.createThread({
        threadId,
        projectId: input.projectId,
        title: input.title.trim() || mSource(msg("New thread")),
        modelSelection: { instanceId: input.provider, model: input.model },
        runtimeMode: input.runtimeMode ?? "full-access",
        interactionMode: input.interactionMode ?? "default",
        branch: null,
        worktreePath: null,
      }),
    );
    return threadId;
  });

  const sendMessage = Effect.fn("T3Server.sendMessage")(function* (input: {
    readonly threadId: ThreadId;
    readonly text: string;
    readonly provider: ProviderInstanceId;
    readonly model: string;
    readonly attachments?: ReadonlyArray<UploadedAttachment> | undefined;
  }) {
    const client = yield* getClient;
    const commandId = yield* nextCommandId;
    const messageId = yield* nextMessageId;
    const attachments = (input.attachments ?? []).map((att) =>
      att.type === "image"
        ? {
            type: "image" as const,
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
          }
        : {
            type: "file" as const,
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
          },
    );
    yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
      type: "message.dispatch",
      commandId,
      threadId: input.threadId,
      messageId,
      createdBy: "user",
      creationSource: "web",
      text: input.text,
      attachments,
      modelSelection: {
        instanceId: input.provider,
        model: input.model,
      },
      deliveryIntent: "auto",
      dispatchMode: { type: "start_immediately" },
    }).pipe(
      inThreadOrder(input.threadId),
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "sendMessage", cause })),
    );
  });

  const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

  const uploadAttachment = Effect.fn("T3Server.uploadAttachment")(function* (input: {
    readonly name: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
  }) {
    const client = yield* getClient;
    const isImage = SUPPORTED_IMAGE_MIMES.has(input.mimeType.toLowerCase());
    const mimeType = input.mimeType.trim() || "application/octet-stream";
    const sizeBytes = input.bytes.byteLength;
    const ticket = yield* client[WS_METHODS.attachmentsCreateUploadUrl](
      isImage
        ? {
            type: "image",
            name: input.name,
            mimeType: mimeType as "image/png" | "image/jpeg" | "image/webp" | "image/gif",
            sizeBytes,
          }
        : {
            type: "file",
            name: input.name,
            mimeType,
            sizeBytes,
          },
    ).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "prepareUpload", cause })),
    );
    const request = HttpClientRequest.post(ticket.relativeUrl).pipe(
      HttpClientRequest.bodyUint8Array(input.bytes, mimeType),
    );
    yield* signedHttp.execute(request).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "upload", cause })),
      Effect.asVoid,
    );
    return {
      type: isImage ? "image" : "file",
      id: ticket.attachmentId,
      name: input.name,
      mimeType,
      sizeBytes,
    } satisfies UploadedAttachment;
  });

  const stopThread = Effect.fn("T3Server.stopThread")(function* (threadId: ThreadId) {
    const client = yield* getClient;
    const commandId = yield* nextCommandId;
    yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
      type: "thread.stop",
      commandId,
      threadId: threadId,
    }).pipe(
      inThreadOrder(threadId),
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "stopThread", cause })),
    );
  });

  const settleThread = (threadId: ThreadId) =>
    triage(
      "settleThread",
      threadId,
      (thread, sent) =>
        queue.optimistic(
          thread,
          ThreadShellUpdates.settle,
          queue.queueWhenOffline(thread, { type: "settle" }, sent),
        ),
      Operations.settleThread({ threadId }),
    );
  const unsettleThread = (threadId: ThreadId) =>
    triage(
      "unsettleThread",
      threadId,
      (thread, sent) =>
        queue.cancelQueued(
          thread,
          "settle",
          queue.optimistic(thread, ThreadShellUpdates.unsettle({ reason: "user" }), sent),
        ),
      Operations.unsettleThread({ threadId, reason: "user" }),
    );
  const archiveThread = (threadId: ThreadId) =>
    command(
      "archiveThread",
      threadId,
      ThreadShellUpdates.archive,
    )(Operations.archiveThread({ threadId }));
  const unarchiveThread = (threadId: ThreadId) =>
    command("restoreThread", threadId)(Operations.unarchiveThread({ threadId }));
  const setPinnedThread = (input: { readonly threadId: ThreadId; readonly pinned: boolean }) =>
    input.pinned
      ? command(
          "pinThread",
          input.threadId,
          ThreadShellUpdates.pin({}),
        )(Operations.pinThread({ threadId: input.threadId }))
      : command(
          "pinThread",
          input.threadId,
          ThreadShellUpdates.unpin,
        )(Operations.unpinThread({ threadId: input.threadId }));
  const snoozeThread = Effect.fn("T3Server.snoozeThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly durationHours?: number;
  }) {
    const now = yield* DateTime.now;
    const snoozedUntil = DateTime.formatIso(DateTime.add(now, { hours: input.durationHours ?? 4 }));
    yield* triage(
      "snoozeThread",
      input.threadId,
      (thread, sent) =>
        queue.optimistic(
          thread,
          ThreadShellUpdates.snooze({ snoozedUntil }),
          queue.queueWhenOffline(thread, { type: "snooze", snoozedUntil }, sent),
        ),
      Operations.snoozeThread({ threadId: input.threadId, snoozedUntil }),
    );
  });
  const unsnoozeThread = (threadId: ThreadId) =>
    triage(
      "unsnoozeThread",
      threadId,
      (thread, sent) =>
        queue.cancelQueued(
          thread,
          "snooze",
          queue.optimistic(thread, ThreadShellUpdates.unsnooze, sent),
        ),
      Operations.unsnoozeThread({ threadId, reason: "user" }),
    );
  const markThreadUnread = (threadId: ThreadId) =>
    command(
      "markUnread",
      threadId,
      ThreadShellUpdates.markUnread,
    )(Operations.markThreadUnread({ threadId }));

  const forkThread = Effect.fn("T3Server.forkThread")(function* (sourceThreadId: ThreadId) {
    const client = yield* getClient;
    const commandId = yield* nextCommandId;
    const targetThreadId = yield* nextThreadId;
    yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
      type: "thread.fork",
      commandId,
      sourceThreadId: sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      inThreadOrder(sourceThreadId),
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "forkThread", cause })),
    );
    return targetThreadId;
  });

  const deleteThread = (threadId: ThreadId) =>
    command(
      "deleteThread",
      threadId,
      ThreadShellUpdates.remove({}),
    )(Operations.deleteThread({ threadId }));
  const renameThread = (input: { readonly threadId: ThreadId; readonly title: string }) => {
    const title = input.title.trim() || mSource(msg("Untitled thread"));
    // apps/web: the new title shows until the server publishes it.
    return command(
      "renameThread",
      input.threadId,
      ThreadShellUpdates.rename({ title }),
    )(Operations.updateThreadMetadata({ threadId: input.threadId, title }));
  };
  const setThreadBranch = (input: { readonly threadId: ThreadId; readonly branch: string }) =>
    command(
      "setThreadBranch",
      input.threadId,
    )(Operations.updateThreadMetadata({ threadId: input.threadId, branch: input.branch }));
  const setModelSelection = (input: {
    readonly threadId: ThreadId;
    readonly provider: ProviderInstanceId;
    readonly model: string;
  }) => {
    const modelSelection = { instanceId: input.provider, model: input.model };
    return command(
      "setModel",
      input.threadId,
      ThreadShellUpdates.setModelSelection({ modelSelection }),
    )(Operations.updateThreadMetadata({ threadId: input.threadId, modelSelection }));
  };
  const setInteractionMode = (input: {
    readonly threadId: ThreadId;
    readonly interactionMode: "default" | "plan";
  }) => command("setInteractionMode", input.threadId)(Operations.setThreadInteractionMode(input));
  const setRuntimeMode = (input: {
    readonly threadId: ThreadId;
    readonly runtimeMode: RuntimeMode;
  }) => command("setRuntimeMode", input.threadId)(Operations.setThreadRuntimeMode(input));
  const respondApproval = (input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly decision: ProviderApprovalDecision;
  }) => command("approvalResponse", input.threadId)(Operations.respondToThreadApproval(input));
  const respondUserInput = (input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly answers: QuestionAnswers;
    readonly attachmentsByQuestionId?: QuestionAttachments | undefined;
    readonly modelSelection?: ModelSelection | undefined;
  }) => {
    const attachments = Object.entries(input.attachmentsByQuestionId ?? {}).filter(
      ([, list]) => list.length > 0,
    );
    return command(
      "questionResponse",
      input.threadId,
    )(
      Operations.respondToThreadUserInput({
        threadId: input.threadId,
        requestId: input.requestId,
        answers: input.answers,
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        // apps/web sends the field only when some answer has files.
        ...(attachments.length === 0
          ? {}
          : {
              attachmentsByQuestionId: Object.fromEntries(
                attachments.map(([questionId, list]) => [questionId, list.map(chatAttachmentOf)]),
              ),
            }),
      }),
    );
  };
  const dismissUserInput = (input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
  }) => command("dismissQuestion", input.threadId)(Operations.dismissThreadUserInput(input));

  const listVcsRefs = Effect.fn("T3Server.listVcsRefs")(function* (cwd: string) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.vcsListRefs]({ cwd }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "listBranches", cause })),
    );
    return result.refs.map((ref): VcsRefItem => ({
      name: ref.name,
      current: ref.current,
      isRemote: ref.isRemote ?? false,
    }));
  });

  const switchVcsRef = Effect.fn("T3Server.switchVcsRef")(function* (input: {
    readonly cwd: string;
    readonly refName: string;
  }) {
    const client = yield* getClient;
    yield* client[WS_METHODS.vcsSwitchRef]({
      cwd: input.cwd,
      refName: input.refName,
    }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "switchBranch", cause })),
    );
  });

  const createVcsWorktreeAhead = Effect.fn("T3Server.createVcsWorktreeAhead")(function* (
    input: VcsCreateWorktreeInput,
  ) {
    const client = yield* getClient;
    yield* client[WS_METHODS.vcsCreateWorktree]({ ...input, path: null }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "createWorktree", cause })),
      Effect.asVoid,
    );
  });

  const createVcsRef = Effect.fn("T3Server.createVcsRef")(function* (input: {
    readonly cwd: string;
    readonly refName: string;
  }) {
    const client = yield* getClient;
    yield* client[WS_METHODS.vcsCreateRef]({
      cwd: input.cwd,
      refName: input.refName.trim(),
      switchRef: true,
    }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "createBranch", cause })),
      Effect.asVoid,
    );
  });

  const terminalWrite = Effect.fn("T3Server.terminalWrite")(function* (input: {
    readonly threadId: ThreadId;
    readonly terminalId: string;
    readonly data: string;
    readonly framing?: Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">;
  }) {
    const client = yield* getClient;
    yield* client[WS_METHODS.terminalWrite]({
      threadId: input.threadId,
      terminalId: input.terminalId,
      data: input.data,
      ...input.framing,
    }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "terminalWrite", cause })),
    );
  });

  const searchProjectEntries = Effect.fn("T3Server.searchProjectEntries")(function* (input: {
    readonly cwd: string;
    readonly query: string;
  }) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.projectsSearchEntries]({
      cwd: input.cwd,
      query: input.query.trim(),
      limit: 20,
    }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "fileSearch", cause })),
    );
    return result.entries.map((e): ProjectFileEntry => ({
      path: e.path,
      kind: e.kind,
    }));
  });

  const createNewProject = Effect.fn("T3Server.createNewProject")(function* (name: string) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.projectsCreateNew]({
      name: name.trim(),
      // The path New project previews is the projects folder, as apps/web.
      useProjectsFolder: true,
    }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "createProject", cause })),
    );
    return {
      projectId: result.projectId,
      workspaceRoot: result.workspaceRoot,
      commitError: result.commitError ?? null,
    };
  });

  const publishRepository = Effect.fn("T3Server.publishRepository")(function* (
    input: SourceControlPublishRepositoryInput,
  ) {
    const client = yield* getClient;
    return yield* client[WS_METHODS.sourceControlPublishRepository](input).pipe(
      Effect.mapError(
        (cause) => new T3ServerRequestError({ operation: "publishRepository", cause }),
      ),
    );
  });

  const openInEditor = Effect.fn("T3Server.openInEditor")(function* (input: {
    readonly cwd: string;
    readonly editor: "cursor" | "vscode" | "zed";
  }) {
    const client = yield* getClient;
    yield* client[WS_METHODS.shellOpenInEditor]({
      cwd: input.cwd,
      editor: input.editor,
    }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "openInEditor", cause })),
      Effect.asVoid,
    );
  });

  return {
    checkAuth,
    shellStream,
    trackThreadVisit: (thread: ScopedThreadRef) => Stream.fromEffectDrain(visits.track(thread)),
    configStream,
    threadStream,
    createThread,
    sendMessage,
    uploadAttachment,
    stopThread,
    settleThread,
    unsettleThread,
    archiveThread,
    unarchiveThread,
    setPinnedThread,
    snoozeThread,
    unsnoozeThread,
    markThreadUnread,
    forkThread,
    deleteThread,
    renameThread,
    setThreadBranch,
    setModelSelection,
    setInteractionMode,
    setRuntimeMode,
    respondApproval,
    respondUserInput,
    dismissUserInput,
    listVcsRefs,
    switchVcsRef,
    createVcsRef,
    createVcsWorktreeAhead,
    terminalWrite,
    searchProjectEntries,
    createNewProject,
    publishRepository,
    openInEditor,
  };
});

export const layer = Layer.effect(T3Server, make);
