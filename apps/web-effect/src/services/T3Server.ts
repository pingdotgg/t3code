import type { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import * as Operations from "@t3tools/client-runtime/operations";
import {
  EnvironmentThreads,
  ThreadCommandQueue,
  ThreadShellUpdates,
} from "@t3tools/client-runtime/state/threads";
import {
  type EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { mFallback, msg } from "gt-i18n";

import { nextCommandId, nextId, nextMessageId, nextThreadId } from "../lib/clientIds.ts";
import {
  extractModelOptions,
  extractServerSummary,
  makeShellProjector,
  projectThreadDetail,
  DEV_REPLAY_PROVIDER,
  TimelineItem,
  type ProjectFileEntry,
  type ProviderModelOption,
  type ServerSummary,
  type ShellState,
  type ThreadDetail,
  type UploadedAttachment,
  type VcsRefItem,
} from "../model.ts";
import * as ServerConfig from "./ServerConfig.ts";
import {
  memoryEnvironmentId,
  memoryModels,
  memoryShell,
  memorySummary,
  memoryThreads,
} from "./T3Server.test-fixtures.ts";
import * as ThreadVisits from "@t3tools/client-runtime/state/thread-visits";
import type * as Environments from "./Environments.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { isElectron } from "../lib/desktop.ts";

export type AuthCheckResult =
  | { readonly _tag: "Authenticated" }
  | { readonly _tag: "NeedsPairing"; readonly reason: string };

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
  diffPreview: "Diff preview failed",
  terminalWrite: "Terminal write failed",
  fileSearch: "File search failed",
  createProject: "Create project failed",
  gitPull: "Git pull failed",
  gitAction: "Git action failed",
  openInEditor: "Open in editor failed",
} as const;
/* oxlint-enable t3code/no-untranslated-copy */

class T3ServerRequestError extends Schema.TaggedError<T3ServerRequestError>()(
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
      "diffPreview",
      "terminalWrite",
      "fileSearch",
      "createProject",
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
      readonly decision: "accept" | "acceptForSession" | "decline" | "cancel";
    }) => Effect.Effect<void, T3ServerError>;
    readonly respondUserInput: (input: {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly answers: Readonly<Record<string, string>>;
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
    readonly terminalWrite: (input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
      readonly data: string;
    }) => Effect.Effect<void, T3ServerError>;
    readonly searchProjectEntries: (input: {
      readonly cwd: string;
      readonly query: string;
    }) => Effect.Effect<ReadonlyArray<ProjectFileEntry>, T3ServerError>;
    readonly createNewProject: (name: string) => Effect.Effect<ProjectId, T3ServerError>;
    readonly openInEditor: (input: {
      readonly cwd: string;
      readonly editor: "cursor" | "vscode" | "zed";
    }) => Effect.Effect<void, T3ServerError>;
  }
>()("@t3tools/web-effect/services/T3Server") {}

const SessionResponseSchema = Schema.Struct({
  authenticated: Schema.optional(Schema.Boolean),
});

const readUrlPairingToken = Effect.sync(() => {
  const params = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const token = (params.get("token") ?? hashParams.get("token"))?.trim() ?? "";
  return token.length > 0 ? Option.some(token) : Option.none<string>();
});

const clearUrlPairingToken = Effect.sync(() => {
  const params = new URLSearchParams(window.location.search);
  params.delete("token");
  const nextSearch = params.toString();
  const nextPath = window.location.pathname === "/pair" ? "/" : window.location.pathname;
  window.history.replaceState(null, "", `${nextPath}${nextSearch ? `?${nextSearch}` : ""}`);
});

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const queue = yield* ThreadCommandQueue.ThreadCommandQueue;
  const threads = yield* EnvironmentThreads.EnvironmentThreads;
  const visits = yield* ThreadVisits.ThreadVisits;
  const http = rpc.http;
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
    if (isElectron) return { _tag: "Authenticated" } as const;
    const maybeToken = yield* readUrlPairingToken;
    if (Option.isSome(maybeToken)) {
      const paired = yield* postBrowserSession(maybeToken.value).pipe(
        Effect.andThen(clearUrlPairingToken),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (paired) {
        return { _tag: "Authenticated" } as const;
      }
    }
    const session = yield* http.execute(HttpClientRequest.get("/api/auth/session")).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(SessionResponseSchema)),
      Effect.map((body) =>
        body.authenticated === true
          ? ({ _tag: "Authenticated" } as const)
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
      return queue.snapshots(environmentId).pipe(
        Stream.filterMap((snapshot) => Result.fromOption(snapshot, () => undefined)),
        Stream.map(project),
      );
    }),
  );

  const configStream: Stream.Stream<ServerConfigSnapshot> = serverConfig.config.pipe(
    ServerConfig.selectConfig(["providers"], (config) => ({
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
        title: input.title.trim() || mFallback(msg("New thread")),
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
    yield* http.execute(request).pipe(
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
    command("archiveThread", threadId)(Operations.archiveThread({ threadId }));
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
    command("markUnread", threadId)(Operations.markThreadUnread({ threadId }));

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
    command("deleteThread", threadId)(Operations.deleteThread({ threadId }));
  const renameThread = (input: { readonly threadId: ThreadId; readonly title: string }) =>
    command(
      "renameThread",
      input.threadId,
    )(
      Operations.updateThreadMetadata({
        threadId: input.threadId,
        title: input.title.trim() || mFallback(msg("Untitled thread")),
      }),
    );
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
    readonly decision: "accept" | "acceptForSession" | "decline" | "cancel";
  }) => command("approvalResponse", input.threadId)(Operations.respondToThreadApproval(input));
  const respondUserInput = (input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly answers: Readonly<Record<string, string>>;
  }) => command("questionResponse", input.threadId)(Operations.respondToThreadUserInput(input));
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
  }) {
    const client = yield* getClient;
    yield* client[WS_METHODS.terminalWrite]({
      threadId: input.threadId,
      terminalId: input.terminalId,
      data: input.data,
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
    }).pipe(
      Effect.mapError((cause) => new T3ServerRequestError({ operation: "createProject", cause })),
    );
    return result.projectId;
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
    setModelSelection,
    setInteractionMode,
    setRuntimeMode,
    respondApproval,
    respondUserInput,
    dismissUserInput,
    listVcsRefs,
    switchVcsRef,
    createVcsRef,
    terminalWrite,
    searchProjectEntries,
    createNewProject,
    openInEditor,
  };
});

export const layer = Layer.effect(T3Server, make);

export function makeMemory(initial?: {
  /** The environment the memory server stands in for; new rows name it. */
  readonly environmentId?: EnvironmentId;
  readonly authenticated?: boolean;
  readonly shell?: ShellState;
  readonly models?: ReadonlyArray<ProviderModelOption>;
  readonly summary?: ServerSummary;
  readonly threads?: Readonly<Record<string, ThreadDetail>>;
}) {
  return Layer.effect(
    T3Server,
    Effect.gen(function* () {
      const environmentId = initial?.environmentId ?? memoryEnvironmentId;
      const authRef = yield* Ref.make(initial?.authenticated ?? true);
      const shellRef = yield* SubscriptionRef.make<ShellState>(initial?.shell ?? memoryShell);
      const models = initial?.models ?? memoryModels;
      const summary = initial?.summary ?? memorySummary(models);
      const detailsRef = yield* SubscriptionRef.make<Readonly<Record<string, ThreadDetail>>>(
        initial?.threads ?? memoryThreads,
      );

      return {
        checkAuth: Ref.get(authRef).pipe(
          Effect.map((ok) =>
            ok
              ? ({ _tag: "Authenticated" } as const)
              : ({ _tag: "NeedsPairing", reason: msg("Pairing required") } as const),
          ),
        ),
        shellStream: SubscriptionRef.changes(shellRef),
        trackThreadVisit: () => Stream.empty,
        configStream: Stream.succeed({ models, summary }),
        threadStream: (threadId) =>
          SubscriptionRef.changes(detailsRef).pipe(
            Stream.filterMap((map) => {
              const detail = map[threadId];
              return detail ? Result.succeed(detail) : Result.failVoid;
            }),
          ),
        createThread: Effect.fn("T3ServerMemory.createThread")(function* (input: {
          readonly projectId: ProjectId;
          readonly title: string;
          readonly provider: ProviderInstanceId;
          readonly model: string;
          readonly interactionMode?: "default" | "plan" | undefined;
          readonly runtimeMode?: RuntimeMode | undefined;
        }) {
          const millis = yield* Clock.currentTimeMillis;
          const now = DateTime.formatIso(yield* DateTime.now);
          // Mints the memory server's id for the new thread.
          const id = ThreadId.make(`thread-${millis}`);
          const interactionMode = input.interactionMode ?? "default";
          const runtimeMode = input.runtimeMode ?? "full-access";
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: [
              {
                id,
                environmentId,
                projectId: input.projectId,
                title: input.title,
                status: "idle",
                provider: input.provider,
                model: input.model,
                interactionMode,
                runtimeMode,
                branch: "main",
                updatedAt: now,
                latestMessagePreview: null,
                hasPendingApproval: false,
                lastError: null,
              },
              ...shell.threads,
            ],
          }));
          yield* SubscriptionRef.update(detailsRef, (map) => ({
            ...map,
            [id]: {
              threadId: id,
              title: input.title,
              status: "idle",
              provider: input.provider,
              model: input.model,
              interactionMode,
              runtimeMode,
              branch: "main",
              items: [],
            },
          }));
          return id;
        }),
        sendMessage: Effect.fn("T3ServerMemory.sendMessage")(function* (input: {
          readonly threadId: ThreadId;
          readonly text: string;
          readonly provider: ProviderInstanceId;
          readonly model: string;
          readonly attachments?: ReadonlyArray<UploadedAttachment> | undefined;
        }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const attachmentSuffix =
            input.attachments && input.attachments.length > 0
              ? ` [${input.attachments.map((a) => a.name).join(", ")}]`
              : "";
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                items: [
                  ...existing.items,
                  TimelineItem.UserMessage({
                    id: TurnItemId.make(`u-${existing.items.length + 1}`),
                    text: `${input.text}${attachmentSuffix}`,
                    createdAt: now,
                  }),
                  TimelineItem.AssistantMessage({
                    id: TurnItemId.make(`a-${existing.items.length + 2}`),
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer stand-in for an agent reply
                    text: `Echo from Effect UI memory server: ${input.text}${attachmentSuffix}`,
                    streaming: false,
                    createdAt: now,
                  }),
                ],
              },
            };
          });
        }),
        uploadAttachment: Effect.fn("T3ServerMemory.uploadAttachment")(function* (input) {
          const id = yield* nextId("att");
          return {
            type: input.mimeType.startsWith("image/") ? "image" : "file",
            id,
            name: input.name,
            mimeType: input.mimeType || "application/octet-stream",
            sizeBytes: input.bytes.byteLength,
          } satisfies UploadedAttachment;
        }),
        stopThread: Effect.fn("T3ServerMemory.stopThread")(function* () {}),
        settleThread: Effect.fn("T3ServerMemory.settleThread")(function* (threadId: ThreadId) {
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === threadId ? { ...t, settled: true, settledAt: now, snoozedUntil: null } : t,
            ),
          }));
        }),
        unsettleThread: Effect.fn("T3ServerMemory.unsettleThread")(function* (threadId: ThreadId) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === threadId ? { ...t, settled: false, settledAt: null } : t,
            ),
          }));
        }),
        archiveThread: Effect.fn("T3ServerMemory.archiveThread")(function* (threadId: ThreadId) {
          yield* SubscriptionRef.update(shellRef, (shell) => {
            const target = shell.threads.find((t) => t.id === threadId);
            return {
              ...shell,
              threads: shell.threads.filter((t) => t.id !== threadId),
              archivedThreads: target
                ? [target, ...(shell.archivedThreads ?? []).filter((t) => t.id !== threadId)]
                : (shell.archivedThreads ?? []),
            };
          });
        }),
        renameThread: Effect.fn("T3ServerMemory.renameThread")(function* (input: {
          readonly threadId: ThreadId;
          readonly title: string;
        }) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === input.threadId ? { ...t, title: input.title } : t,
            ),
          }));
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return { ...map, [input.threadId]: { ...existing, title: input.title } };
          });
        }),
        setModelSelection: Effect.fn("T3ServerMemory.setModelSelection")(function* (input: {
          readonly threadId: ThreadId;
          readonly provider: ProviderInstanceId;
          readonly model: string;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                provider: input.provider,
                model: input.model,
              },
            };
          });
        }),
        setInteractionMode: Effect.fn("T3ServerMemory.setInteractionMode")(function* (input: {
          readonly threadId: ThreadId;
          readonly interactionMode: "default" | "plan";
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                interactionMode: input.interactionMode,
              },
            };
          });
        }),
        setRuntimeMode: Effect.fn("T3ServerMemory.setRuntimeMode")(function* (input: {
          readonly threadId: ThreadId;
          readonly runtimeMode: RuntimeMode;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                runtimeMode: input.runtimeMode,
              },
            };
          });
        }),
        respondApproval: Effect.fn("T3ServerMemory.respondApproval")(function* (input: {
          readonly threadId: ThreadId;
          readonly requestId: RuntimeRequestId;
          readonly decision: "accept" | "acceptForSession" | "decline" | "cancel";
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                items: existing.items.map((item) =>
                  item._tag === "ApprovalRequest" && item.requestId === input.requestId
                    ? TimelineItem.ApprovalRequest({ ...item, status: input.decision })
                    : item,
                ),
              },
            };
          });
        }),
        respondUserInput: Effect.fn("T3ServerMemory.respondUserInput")(function* (input: {
          readonly threadId: ThreadId;
          readonly requestId: RuntimeRequestId;
          readonly answers: Readonly<Record<string, string>>;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                items: existing.items.map((item) =>
                  item._tag === "UserInputRequest" && item.requestId === input.requestId
                    ? TimelineItem.UserInputRequest({ ...item, status: "completed" })
                    : item,
                ),
              },
            };
          });
        }),
        dismissUserInput: Effect.fn("T3ServerMemory.dismissUserInput")(function* (input: {
          readonly threadId: ThreadId;
          readonly requestId: RuntimeRequestId;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                items: existing.items.map((item) =>
                  item._tag === "UserInputRequest" && item.requestId === input.requestId
                    ? TimelineItem.UserInputRequest({ ...item, status: "dismissed" })
                    : item,
                ),
              },
            };
          });
        }),
        listVcsRefs: Effect.fn("T3ServerMemory.listVcsRefs")(() =>
          Effect.succeed([
            { name: "main", current: true, isRemote: false },
            { name: "feat/effect-ui", current: false, isRemote: false },
          ] satisfies ReadonlyArray<VcsRefItem>),
        ),
        switchVcsRef: Effect.fn("T3ServerMemory.switchVcsRef")(() => Effect.void),
        createVcsRef: Effect.fn("T3ServerMemory.createVcsRef")(() => Effect.void),
        terminalWrite: Effect.fn("T3ServerMemory.terminalWrite")(function* () {}),
        searchProjectEntries: Effect.fn("T3ServerMemory.searchProjectEntries")(({ query }) => {
          const all: ReadonlyArray<ProjectFileEntry> = [
            { path: "apps/web-effect/src/components/App.ts", kind: "file" },
            { path: "apps/web-effect/src/components/ThreadView.ts", kind: "file" },
            { path: "apps/web-effect/src/services/T3Server.ts", kind: "file" },
          ];
          const q = query.trim().toLowerCase();
          return Effect.succeed(
            q.length === 0 ? all : all.filter((e) => e.path.toLowerCase().includes(q)),
          );
        }),
        createNewProject: Effect.fn("T3ServerMemory.createNewProject")(function* (name) {
          const id = ProjectId.make(`proj-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`);
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            projects: [
              ...shell.projects,
              {
                id,
                environmentId,
                title: name,
                workspaceRoot: `/workspace/${name}`,
                defaultProvider: DEV_REPLAY_PROVIDER,
                defaultModel: "showcase",
              },
            ],
          }));
          return id;
        }),
        unarchiveThread: Effect.fn("T3ServerMemory.unarchiveThread")(function* (
          threadId: ThreadId,
        ) {
          yield* SubscriptionRef.update(shellRef, (shell) => {
            const archived = shell.archivedThreads ?? [];
            const found = archived.find((t) => t.id === threadId);
            if (!found) return shell;
            return {
              ...shell,
              threads: [found, ...shell.threads],
              archivedThreads: archived.filter((t) => t.id !== threadId),
            };
          });
        }),
        setPinnedThread: Effect.fn("T3ServerMemory.setPinnedThread")(function* (input: {
          readonly threadId: ThreadId;
          readonly pinned: boolean;
        }) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === input.threadId ? { ...t, pinned: input.pinned } : t,
            ),
          }));
        }),
        snoozeThread: Effect.fn("T3ServerMemory.snoozeThread")(function* (input: {
          readonly threadId: ThreadId;
          readonly durationHours?: number;
        }) {
          const baseMs = Math.max(DateTime.toEpochMillis(yield* DateTime.now), 1_800_000_000_000);
          const snoozedUntil = DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(baseMs), { hours: input.durationHours ?? 4 }),
          );
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === input.threadId ? { ...t, snoozedUntil } : t,
            ),
          }));
        }),
        unsnoozeThread: Effect.fn("T3ServerMemory.unsnoozeThread")(function* (threadId: ThreadId) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === threadId ? { ...t, snoozedUntil: null } : t,
            ),
          }));
        }),
        markThreadUnread: Effect.fn("T3ServerMemory.markThreadUnread")(function* (
          threadId: ThreadId,
        ) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === threadId ? { ...t, lastVisitedAt: "1970-01-01T00:00:00.000Z" } : t,
            ),
          }));
        }),
        forkThread: Effect.fn("T3ServerMemory.forkThread")(function* (sourceThreadId: ThreadId) {
          const targetId = yield* nextThreadId;
          const shell = yield* SubscriptionRef.get(shellRef);
          const source = shell.threads.find((t) => t.id === sourceThreadId);
          if (source) {
            const forked = {
              ...source,
              id: targetId,
              // oxlint-disable-next-line t3code/no-untranslated-copy -- memory-layer stand-in for a server-assigned title
              title: `${source.title} (fork)`,
            };
            yield* SubscriptionRef.update(shellRef, (s) => ({
              ...s,
              threads: [forked, ...s.threads],
            }));
            yield* SubscriptionRef.update(detailsRef, (map) => {
              const existing = map[sourceThreadId];
              return existing
                ? { ...map, [targetId]: { ...existing, threadId: targetId, title: forked.title } }
                : map;
            });
          }
          return targetId;
        }),
        deleteThread: Effect.fn("T3ServerMemory.deleteThread")(function* (threadId: ThreadId) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.filter((t) => t.id !== threadId),
            archivedThreads: (shell.archivedThreads ?? []).filter((t) => t.id !== threadId),
          }));
        }),
        openInEditor: Effect.fn("T3ServerMemory.openInEditor")(function* () {}),
      };
    }),
  );
}
