import { showsCodexCliNotice } from "@t3tools/client-runtime/codex-cli-switch";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import {
  CloudSpeechError,
  CloudSpeechKeys,
  type CloudSpeechProvider,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  EnvironmentSpeechModelDownload,
  EnvironmentSpeechModels,
  type EnvironmentSpeechPostProcessingRequest,
  EnvironmentSpeechPostProcessingResult,
  EnvironmentSpeechStatus,
  EnvironmentSpeechTranscriptionResult,
  SPEECH_STREAM_PATH,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { EnvironmentInternalError } from "@t3tools/contracts/environmentHttp";
import {
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
} from "@t3tools/contracts/providerUsageLimits";
import {
  EnvironmentId,
  CommandId,
  MessageId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2LimitRecoveryUpdate,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ServerConfig, type ServerProvider } from "@t3tools/contracts/server";
import { type VoiceMicrophoneEntry } from "@t3tools/contracts/settings";
import { type ResponseContextRecord } from "@t3tools/contracts/composerContext";
import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { type VcsRef } from "@t3tools/contracts/git";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  replaceComposerContextReferences,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { usageLimitNoticeResetAt } from "@t3tools/shared/orchestrationV2ThreadError";
import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
import type { M } from "gt-i18n";
import { asText, messagesFor, storedMessages, withDetail } from "../i18n/messages.ts";
import {
  errorI18nMessage,
  resolveMarkedText,
  translatableMessage,
} from "@t3tools/client-runtime/errors";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  indirectUploadRoute,
  isDirectUploadConnection,
  type PreparedConnection,
  presentConnectionDiagnosis,
  presentConnectionState,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { directFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { createDraftSaveReporter } from "@t3tools/client-runtime/state/saved-drafts";
import {
  type ComposerThreadCandidate,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@t3tools/client-runtime/composerThreadItems";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { ThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import { withDeviceHubQuery } from "@t3tools/client-runtime/device/hub-access";
import {
  openSpeechStream,
  speechModelDownloadErrorDetail,
} from "@t3tools/client-runtime/voice-input";
import * as SpeechPrewarm from "./SpeechPrewarm.ts";
import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import * as Operations from "@t3tools/client-runtime/operations";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  sideChatTurnKey,
  type UnconfirmedSideChatFork,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import { msg } from "gt-i18n";
import { nextCommandId, nextId, nextMessageId, nextThreadId } from "../lib/clientIds.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { EnvironmentThreads } from "@t3tools/client-runtime/state/threads";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { PromptsSent } from "./PromptsSent.ts";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  type DraftContext,
  StashEntry,
  StoredDraft,
  type StoredDraftFile,
  ComposerCatalog,
  type CitedContextRecord,
  type ComposerEnvironmentNotices,
  type ComposerCatalogProvider,
  type LaunchThreadInput,
  type LimitRecoveryNotice,
  type ProjectCloneNotice,
  type ProviderStatusNotice,
  type CodexCliNoticeTarget,
  type ModelOptionSelection,
  ThreadMention,
  ThreadSearchResult,
  type ProjectMention,
  type RuntimeModeValue,
  type SendPromptInput,
  type SideChatAttempt,
} from "../domain/composer/composerSchemas.ts";
import {
  attachmentContextId,
  attachmentContextRecords,
  attachmentReference,
  isPastedTextAttachment,
  snapShotSourceOf,
} from "../domain/composer/composerLogic.ts";
import {
  MAX_STASH_ENTRIES,
  moveDraftEntry,
  PROMPT_STASH_KEY,
  readDraft,
  readStash as readSavedStash,
  tryReadDraft,
  writeDraft as writeSavedDraft,
  writeStash as writeSavedStash,
} from "../components/composer/composerDraftFile.ts";
import { isEmptyDraftContext, readDraftContext } from "../components/composer/draftContext.ts";
import { StorageReadError } from "../lib/storage.ts";
import { hasPendingKeys, movePendingKeys } from "../components/composer/pendingKeys.ts";
import { hasReviewComments, moveReviewComments } from "../components/composer/reviewComments.ts";
import type { UploadedAttachment } from "../model.ts";
import * as Environments from "./Environments.ts";
import { welcomeGuidesInstance } from "../components/onboarding/welcomeLogic.ts";
import { welcomeSetupFor } from "../components/onboarding/welcomeSetupLogic.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as AttachmentUploads from "./AttachmentUploads.ts";
import * as Microphone from "./Microphone.ts";
import type { AttachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import { discardUnusedSideChat } from "../components/sideChat/sideChatApi.ts";

const COMPOSER_FAILURES = {
  compact: "Compaction failed",
  limitRecovery: "Could not change auto-resume",
  projectClone: "Project clone action failed",
  sendPrompt: "Send message failed",
  setRuntimeMode: "Change permissions failed",
  launchThread: "Start thread failed",
  restartAgentSession: "Restart agent session failed",
  forkSideChat: "Side chat failed",
  promptSuggestion: "Prompt suggestion failed",
  ensureScratch: "Could not start without a project",
  uploadFeedback: "Could not send feedback to OpenAI",
  consumeResetCredit: "Could not use the reset credit.",
} as const;

export class ComposerRequestError extends Schema.TaggedError<ComposerRequestError>()(
  "ComposerRequestError",
  {
    operation: Schema.Literals([
      "compact",
      "sendPrompt",
      "setRuntimeMode",
      "launchThread",
      "restartAgentSession",
      "forkSideChat",
      "promptSuggestion",
      "ensureScratch",
      "limitRecovery",
      "projectClone",
      "uploadFeedback",
      "consumeResetCredit",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return COMPOSER_FAILURES[this.operation];
  }
}

const isComposerRequestError = Schema.is(ComposerRequestError);

export class VoiceCaptureError extends Schema.TaggedError<VoiceCaptureError>()(
  "VoiceCaptureError",
  {
    stage: Schema.Literals([
      "prepare",
      "microphone",
      "record",
      "transcribe",
      "cleanup",
      "models",
      "download",
    ]),
    cause: Schema.Defect(),
    /** The failed recording `voice.retry` can transcribe again, kept until the next one starts. */
    recording: Schema.optional(Schema.String),
    /**
     * What to show instead of the stage's message, as apps/web shows a cloud provider's own
     * error (untranslated there too) or a destination that needs fixing in Settings.
     */
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.reason !== undefined) return this.reason;
    switch (this.stage) {
      case "prepare":
        return msg("Could not prepare voice transcription.");
      case "microphone":
        return msg("Microphone access is required for voice input.");
      case "record":
        return msg("Could not start voice recording.");
      case "transcribe":
        return msg("Voice transcription failed. Check the destination in Settings → Voice.");
      case "cleanup":
        return msg("Transcript cleanup failed");
      case "models":
        return msg("Could not load transcription models. Check the connection and try again.");
      case "download":
        return msg(
          "Could not download the model. Check this environment's connection and try again.",
        );
    }
  }
}

/** The microphone level (0–1) and the live transcript of the recording now running. */
export interface VoiceActivity {
  readonly level: number;
  /** Counts levels received, so a level row scrolls on even when the level repeats. */
  readonly levels: number;
  readonly preview: SpeechStreamText | null;
}

export const IDLE_ACTIVITY: VoiceActivity = { level: 0, levels: 0, preview: null };

/** The running recording failing on its own: a disconnected or muted mic, or stopped audio. */
export type VoiceInterruption = Microphone.MicrophoneInterruption;

/** apps/web's cloud destination: a provider's API, reached through the environment that holds its key. */
export interface CloudVoiceTarget {
  readonly environmentId: EnvironmentId;
  readonly provider: CloudSpeechProvider;
  /** The exact OpenRouter model the grant names; null for the other providers. */
  readonly model: string | null;
  /** Whether this device still sends its audio there, asked again right before it is sent. */
  readonly stillChosen: Effect.Effect<boolean>;
}

/**
 * The transcription request apps/web's client-runtime sends: the environment's own model, or
 * `transcribeCloud` with the provider (and OpenRouter's `?model=`). Same encoded PCM body.
 */
export const transcriptionRequest = (
  pcm: Uint8Array,
  options: SpeechTranscriptionOptions,
  cloud: Pick<CloudVoiceTarget, "provider" | "model"> | null,
) =>
  HttpClientRequest.post(
    cloud === null ? "/api/voice/transcribe" : `/api/voice/cloud/${cloud.provider}/transcribe`,
  ).pipe(
    (request) =>
      cloud?.model == null ? request : HttpClientRequest.setUrlParam(request, "model", cloud.model),
    HttpClientRequest.bodyUint8Array(
      encodeSpeechPcmRequest(pcm, options),
      "application/octet-stream",
    ),
  );

const decodeCloudSpeechError = Schema.decodeUnknownOption(CloudSpeechError);
const decodeInternalError = Schema.decodeUnknownOption(EnvironmentInternalError);

/**
 * Sends one recording to be transcribed. A provider's refusal (a missing or rejected key, a
 * usage limit) shows the provider's own message, as apps/web's transcribeCloudPcm does.
 */
export const transcribeWith = Effect.fn("ComposerApi.transcribeWith")(function* (
  http: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
) {
  return yield* HttpClient.filterStatusOk(http)
    .execute(request)
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentSpeechTranscriptionResult)),
      Effect.map((result) => result.text.trim()),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const response = cause._tag === "HttpClientError" ? cause.response : undefined;
          const body = response === undefined ? Option.none() : yield* Effect.option(response.json);
          const refusal = Option.flatMap(body, decodeCloudSpeechError);
          return yield* new VoiceCaptureError({
            stage: "transcribe",
            cause,
            ...(Option.isSome(refusal) ? { reason: refusal.value.message } : {}),
          });
        }),
      ),
    );
});

export type ComposerError = ComposerRequestError | Environments.ClientError | AttachmentUploadError;

/** A failure's title, resolved now in the language on screen, then the error it wrapped. */
/** What the composer shows for a failure: the operation, then the error it wrapped. */
export const composerErrorText = (error: { readonly _tag: string; readonly message: string }) => {
  if (!isComposerRequestError(error)) {
    const marked = errorI18nMessage(error);
    return marked === undefined ? error.message : resolveMarkedText(marked, storedMessages);
  }
  const cause = Environments.isClientError(error.cause) ? error.cause.message : String(error.cause);
  switch (error.operation) {
    case "compact":
      return withDetail(msg("Failed to compact context."), cause);
    case "sendPrompt":
      return withDetail(msg("Failed to send message."), cause);
    case "launchThread":
      return withDetail(msg("Could not start thread"), cause);
    case "setRuntimeMode":
      return asText(msg`Change permissions failed: ${{ error: cause }}`);
    case "restartAgentSession":
      return asText(msg`Restart agent session failed: ${{ error: cause }}`);
    case "forkSideChat":
      return withDetail(msg("Could not start a side chat."), cause);
    case "promptSuggestion":
      return asText(msg`Prompt suggestion failed: ${{ error: cause }}`);
    case "ensureScratch":
      return withDetail(msg("Could not start without a project"), cause);
    case "limitRecovery":
      return withDetail(msg("Could not change auto-resume"), cause);
    case "projectClone":
      return asText(msg`Project clone action failed: ${{ error: cause }}`);
    case "uploadFeedback":
      return withDetail(msg("Could not send feedback to OpenAI"), cause);
    case "consumeResetCredit":
      return withDetail(msg("Could not use the reset credit."), cause);
  }
};

export type SideChatStart =
  | { readonly _tag: "Started"; readonly threadId: ThreadId }
  | {
      readonly _tag: "Unconfirmed";
      readonly attempt: SideChatAttempt;
      /** Why the check failed, when it did rather than finding no message. */
      readonly detail: string | null;
    };

/** The send may have landed though its reply was lost, as apps/web's isAtomCommandOutcomeUnknown. */
const outcomeUnknown = (cause: Cause.Cause<unknown>) =>
  isAtomCommandOutcomeUnknown(AsyncResult.failure(cause));

const failureDetail = (error: unknown) => {
  if (Environments.isClientError(error)) return error.message;
  const marked = errorI18nMessage(error);
  if (marked !== undefined) return resolveMarkedText(marked, storedMessages);
  return error instanceof Error ? error.message : String(error);
};

/**
 * apps/web's sideChatTurnKey: the message's text, attachments and context. An uploaded
 * attachment keeps its id across retries of the same draft, so it stands for the draft's.
 */
const sideChatTurnKeyOf = (message: SendPromptInput, environmentId: EnvironmentId) => {
  const context = messageContext(
    message.text,
    environmentId,
    message.threadMentions,
    message.attachments,
    message.annotations,
    message.replyTo,
  );
  return sideChatTurnKey({
    text: message.text,
    attachments: message.attachments,
    draftAttachments: message.attachments,
    context: "context" in context ? context.context : undefined,
  });
};

/** apps/web's waitForThreadShell timeout for a forked side chat to reach this client. */
const SIDE_CHAT_ARRIVAL = "5 seconds";

export class ComposerApi extends Context.Service<
  ComposerApi,
  {
    /** Provider catalog: models with option descriptors, skills, slash commands and runtime modes. */
    readonly catalog: Stream.Stream<ComposerCatalog>;
    readonly loadDraft: (key: string) => Effect.Effect<Option.Option<StoredDraft>>;
    readonly saveDraft: (key: string, draft: StoredDraft) => Effect.Effect<void>;
    /**
     * apps/web's moveComposerContent: an unsent draft follows its thread to the key it continues
     * under. Both stay as they are when `to` already holds a draft of its own.
     */
    readonly moveDraft: (from: string, to: string) => Effect.Effect<void>;
    /**
     * Part of apps/web's draftHasUnsentWork: content, context, review comments or pasted keys,
     * in this tab's unsaved edits or in a draft another tab saved.
     */
    readonly holdsUnsentWork: (key: string) => Effect.Effect<boolean>;
    /**
     * Runs a composer's send to the end even once the composer goes away, as apps/web's does;
     * until it is answered, thread key `key` holds unsent work.
     */
    readonly keepSending: <A, E>(key: string, send: Effect.Effect<A, E>) => Effect.Effect<A, E>;
    /** A composer's edits while they wait for typing to pause, as apps/web's store holds them. */
    readonly holdUnsavedEdits: (key: string, draft: () => StoredDraft) => Effect.Effect<void>;
    /** A composer with nothing left to save, after a save or a send cleared it. */
    readonly dropUnsavedEdits: (key: string) => Effect.Effect<void>;
    /** Runs while a composer edits `key`; once it stops, the edits still unsaved are saved. */
    readonly saveUnsavedEditsOnClose: (key: string) => Stream.Stream<never>;
    /**
     * The composer's save: images still uploading keep their bytes in the draft, as apps/web's.
     * When storage can't hold them, the draft is kept without them; answers those images' ids,
     * whether storage took the draft, and `warn` on the first of a run of refused saves, as
     * apps/web warns once.
     */
    readonly persistDraft: (
      key: string,
      draft: StoredDraft,
    ) => Effect.Effect<{
      readonly unsaved: ReadonlyArray<string>;
      readonly saved: boolean;
      readonly warn: boolean;
    }>;
    readonly listStash: Effect.Effect<ReadonlyArray<StashEntry>>;
    /**
     * apps/web's promptStashStore: the stash now, then as any composer in this tab or another tab
     * changes it, so every composer shows the one list.
     */
    readonly stash: Stream.Stream<ReadonlyArray<StashEntry>>;
    readonly saveStash: (input: {
      readonly text: string;
      readonly attachments: ReadonlyArray<UploadedAttachment>;
      readonly previews?: Readonly<Record<string, string>> | undefined;
      readonly files?: ReadonlyArray<StoredDraftFile> | undefined;
      readonly context?: DraftContext | undefined;
      readonly secretEnvironmentId?: EnvironmentId | undefined;
    }) => Effect.Effect<ReadonlyArray<StashEntry>>;
    readonly removeStash: (id: string) => Effect.Effect<ReadonlyArray<StashEntry>>;
    /** `message.dispatch` with options, queue or steer delivery, and fresh sessions. */
    readonly sendPrompt: (input: SendPromptInput) => Effect.Effect<void, ComposerError>;
    /**
     * apps/web's held send: waits for `waitFor` in the page's upload queue, puts each landed
     * attachment in place of its chips, then sends. It runs whether or not the composer that
     * started it is still on screen; `settle` hears how it ended.
     */
    readonly sendWhenUploaded: (
      input: SendPromptInput,
      waitFor: ReadonlyArray<{
        readonly id: string;
        readonly type: "image" | "file";
        readonly replaces: ReadonlyArray<string>;
      }>,
      /** Hears how it ended: null once sent, else the failure's text. */
      settle: (failure: string | null) => Effect.Effect<void>,
      /**
       * apps/web's sendingDraftsByThreadKey: the sent draft, which a page that goes away before
       * the send lands saves under `key` in place of an empty one, so a reload keeps the message.
       */
      keepSaved?: { readonly key: string; readonly draft: StoredDraft },
    ) => Effect.Effect<void>;
    /**
     * `orchestration.launchThread`: creates the thread and its first run in one commit. The id is
     * client-minted (`threadId`, or a fresh one), as apps/web mints it, so the UI can open it first.
     */
    readonly launchThread: (
      input: LaunchThreadInput,
      threadId?: ThreadId,
    ) => Effect.Effect<ThreadId, ComposerError>;
    /** A new-thread draft's branches, each with the worktree it is checked out in; `query` finds a few by name. */
    readonly listDraftRefs: (cwd: string, query?: string) => Effect.Effect<ReadonlyArray<DraftRef>>;
    /**
     * The checkout's refs from `cursor` on, as apps/web's paginated branch list, the server
     * finding them by `query` when there is one; null on failure.
     */
    readonly listDraftRefPage: (
      cwd: string,
      cursor: number,
      query?: string,
    ) => Effect.Effect<DraftRefPage | null>;
    /** apps/web's resolvePreviousWorktreeSeed: the project's most recently updated worktree. */
    readonly previousWorktree: (projectId: ProjectId) => Stream.Stream<PreviousWorktree | null>;
    /** Whether the project tracks folders, so a worktree thread can take its repositories. */
    readonly tracksFolders: (projectId: ProjectId) => Stream.Stream<boolean>;
    /** Finds or creates the environment's scratch project, as apps/web's openScratch. */
    readonly ensureScratchProject: Effect.Effect<ProjectId, ComposerError>;
    /**
     * Loads the provider's skills and commands for `cwd` (apps/web's workspace snapshot refresh);
     * the catalog then carries them.
     */
    readonly refreshWorkspace: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      /** Rescan the cwd instead of reading the server's cached skills. */
      readonly fresh?: boolean;
    }) => Effect.Effect<void>;
    /** Threads to mention with `@`, ranked like the command palette; an empty query matches none. */
    readonly searchThreads: (
      query: string,
      excludeThreadId?: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadSearchResult>, ComposerError>;
    /** Projects on this machine to mention with `@` as their folders; an empty query matches none. */
    readonly searchProjects: (query: string) => Effect.Effect<ReadonlyArray<ProjectMention>>;
    /** The server's predicted next prompt for a thread, or null when it has none. */
    readonly promptSuggestion: (threadId: ThreadId) => Stream.Stream<string | null, ComposerError>;
    /**
     * apps/web's "Restart agent session": detaches the thread's provider sessions so the next
     * message starts a fresh one, then asks the provider to reload its skills and tools.
     */
    readonly restartAgentSession: (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
    }) => Effect.Effect<void, ComposerError>;
    /**
     * Forks a side chat off a thread's latest stable point, in `runtimeMode` when given (the parent
     * composer's), and returns the new thread's id.
     */
    readonly forkSideChat: (
      sourceThreadId: ThreadId,
      runtimeMode: RuntimeModeValue | null,
    ) => Effect.Effect<ThreadId, ComposerError>;
    /**
     * apps/web's useSideChat with a message: forks a side chat off the message's thread and sends
     * the message there. A message sent before without an answer is not sent again: this checks
     * whether it landed, and answers `Unconfirmed` while that stays unknown.
     */
    readonly sendSideChat: (
      message: SendPromptInput,
      runtimeMode: RuntimeModeValue | null,
    ) => Effect.Effect<SideChatStart, ComposerError>;
    /** Forgets an unconfirmed side chat message, so sending it again starts a new side chat. */
    readonly forgetSideChatAttempt: (attempt: SideChatAttempt) => Effect.Effect<void>;
    /** Deletes a side chat that got no message or run, after its start failed past the fork. */
    readonly discardSideChat: (threadId: ThreadId) => Effect.Effect<void>;
    /** Whether the thread has a provider session, which Codex `/feedback` reports on. */
    readonly providerThreadStarted: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Codex `/feedback`: uploads the thread's session logs; answers the feedback thread id. */
    readonly uploadFeedback: (input: {
      readonly threadId: ThreadId;
      readonly reason?: string;
    }) => Effect.Effect<string, ComposerError>;
    /**
     * apps/web's AuthProvidersManageScope: this session may spend the provider's reset credits.
     * Waits for the environment's session, so callers that must not block read it apart.
     */
    readonly canManageProviders: Effect.Effect<boolean>;
    /** Spends a provider account's banked usage reset. */
    readonly consumeResetCredit: (
      input: ProviderConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, ComposerError>;
    /** apps/web's usage-limit recovery state for a thread whose latest run hit a limit. */
    readonly limitRecovery: (threadId: ThreadId) => Stream.Stream<LimitRecoveryNotice | null>;
    readonly updateLimitRecovery: (input: {
      readonly threadId: ThreadId;
      readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
    }) => Effect.Effect<void, ComposerError>;
    /** apps/web's ProviderStatusBanner state for one provider instance, or null when it is fine. */
    readonly providerStatus: (
      instanceId: ProviderInstanceId,
    ) => Stream.Stream<ProviderStatusNotice | null>;
    readonly refreshProviderStatus: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    /**
     * apps/web's useCodexCliNotice before its dismissals: the provider when it is a ChatGPT
     * connection this session may switch to the Codex CLI, else null.
     */
    readonly codexCliNotice: (
      instanceId: ProviderInstanceId,
    ) => Stream.Stream<CodexCliNoticeTarget | null>;
    /** The project's clone or file copy still in progress or failed, as useProjectClone reads it. */
    readonly projectClone: (projectId: ProjectId) => Stream.Stream<ProjectCloneNotice | null>;
    /** Cancels or retries a clone, or removes the project it was cloning into. */
    readonly projectCloneAction: (input: {
      readonly projectId: ProjectId;
      readonly action: "cancel" | "retry" | "remove";
    }) => Effect.Effect<void, ComposerError>;
    /** The connection and server-update state of one environment. */
    readonly notices: (environmentId: EnvironmentId) => Stream.Stream<ComposerEnvironmentNotices>;
    readonly retryConnection: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /** apps/web's "Disconnect server": switches the environment off, hiding its threads. */
    readonly disconnect: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<
      void,
      Effect.Error<ReturnType<Environments.Environments["Service"]["setEnabled"]>>
    >;
    /** Server-side dictation: recording happens in the browser, transcription on the server. */
    readonly voice: {
      /** That environment's transcriber, or null when it cannot be read. */
      readonly status: (
        environmentId: EnvironmentId,
      ) => Effect.Effect<EnvironmentSpeechStatus | null>;
      /**
       * apps/web's prewarmEnvironmentSpeech: loads the environment's model when the mic is about
       * to be pressed, at most once per interval. Never fails.
       */
      readonly prewarm: (environmentId: EnvironmentId) => Effect.Effect<void>;
      /** Fails with the provider's "Add your … API key" when the environment holds no key. */
      readonly requireCloudKey: (
        target: CloudVoiceTarget,
      ) => Effect.Effect<void, VoiceCaptureError>;
      /**
       * Records from the first connected microphone in the user's saved order. `live` also
       * streams the audio to the environment, whose partial transcript `activity` reports;
       * `cloud` transcribes the recording with that provider instead.
       */
      readonly start: (
        microphones: ReadonlyArray<VoiceMicrophoneEntry>,
        options?: {
          readonly transcription: SpeechTranscriptionOptions;
          readonly live: boolean;
          /** The environment the device's grant transcribes on; the audio goes there. */
          readonly environmentId?: EnvironmentId | undefined;
          readonly cloud?: CloudVoiceTarget | undefined;
        },
      ) => Effect.Effect<void, VoiceCaptureError>;
      /** The running recording's level and live transcript; idle values between recordings. */
      readonly activity: Stream.Stream<VoiceActivity>;
      /** The running recording failing on its own: a disconnected or muted mic, or stopped audio. */
      readonly interruptions: Stream.Stream<VoiceInterruption>;
      /** A recording is under way, not yet stopped or cancelled. */
      readonly recording: Effect.Effect<boolean>;
      /** A failed transcription keeps the recording; its error names it for `retry`. */
      readonly stop: Effect.Effect<string, VoiceCaptureError>;
      /** apps/web's Retry: transcribes the kept recording again instead of recording anew. */
      readonly retry: (recording: string) => Effect.Effect<string, VoiceCaptureError>;
      /** Keeps on-device dictation's failed recording for its Retry; returns the recording's id. */
      readonly keepRecording: (pcm: Uint8Array) => Effect.Effect<string>;
      /** Takes a kept recording back, or null once a newer recording or cancel dropped it. */
      readonly takeRecording: (recording: string) => Effect.Effect<Uint8Array | null>;
      /** Ends the recording without transcribing, for on-device dictation; null when nothing was heard. */
      readonly stopRecording: Effect.Effect<Uint8Array | null>;
      readonly cancel: Effect.Effect<void>;
      /** apps/web's transcript cleanup on the environment, a separate opt-in. */
      readonly cleanUp: (
        request: EnvironmentSpeechPostProcessingRequest,
      ) => Effect.Effect<string, VoiceCaptureError>;
      /** The transcribing environment's catalog, with benchmarks for first-run setup's pick. */
      readonly models: (
        environmentId: EnvironmentId,
        benchmarks: boolean,
      ) => Effect.Effect<EnvironmentSpeechModels, VoiceCaptureError>;
      readonly downloadModel: (
        environmentId: EnvironmentId,
        modelId: string,
      ) => Effect.Effect<EnvironmentSpeechModelDownload, VoiceCaptureError>;
      readonly selectModel: (
        environmentId: EnvironmentId,
        modelId: string,
      ) => Effect.Effect<void, VoiceCaptureError>;
      readonly cancelModelDownload: (
        environmentId: EnvironmentId,
        modelId: string,
      ) => Effect.Effect<void, VoiceCaptureError>;
    };
  }
>()("@t3tools/web-effect/services/ComposerApi") {}

export const DraftRef = Schema.Struct({
  name: Schema.String,
  current: Schema.Boolean,
  isRemote: Schema.Boolean,
  isDefault: Schema.Boolean,
  worktreePath: Schema.NullOr(Schema.String),
});
export type DraftRef = typeof DraftRef.Type;

export const DraftRefPage = Schema.Struct({
  refs: Schema.Array(DraftRef),
  /** Where the next page starts; null once every ref is listed. */
  nextCursor: Schema.NullOr(Schema.Number),
  /** How many refs the search finds in all, for "Showing N of M refs". */
  totalCount: Schema.Number,
});
export type DraftRefPage = typeof DraftRefPage.Type;

export const PreviousWorktree = Schema.Struct({
  worktreePath: Schema.String,
  branch: Schema.NullOr(Schema.String),
});
export type PreviousWorktree = typeof PreviousWorktree.Type;

/** apps/web's resolvePreviousWorktreeSeed over a shell snapshot's threads. */
const previousWorktreeOf = (
  snapshot: OrchestrationV2ShellSnapshot,
  projectId: ProjectId,
): PreviousWorktree | null => {
  let latest: { readonly seed: PreviousWorktree; readonly at: number } | null = null;
  for (const thread of snapshot.threads) {
    if (thread.projectId !== projectId || !thread.worktreePath || thread.archivedAt !== null) {
      continue;
    }
    const at = DateTime.toEpochMillis(thread.updatedAt);
    if (latest === null || at > latest.at) {
      latest = { seed: { worktreePath: thread.worktreePath, branch: thread.branch }, at };
    }
  }
  return latest?.seed ?? null;
};

const KNOWN_RUNTIME_MODES = new Set<string>(RuntimeMode.literals);

/**
 * apps/web promptStashStore's storage listener: the stash as another tab leaves it. Cleared site
 * data empties it; storage this tab can't read or decode leaves it as it is.
 */
const otherTabStash: Stream.Stream<ReadonlyArray<StashEntry>> = Stream.callback((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (typeof window === "undefined") return null;
      const listener = (event: StorageEvent) => {
        if (event.key !== PROMPT_STASH_KEY && event.key !== null) return;
        try {
          window.localStorage.getItem(PROMPT_STASH_KEY);
        } catch {
          return;
        }
        Queue.offerUnsafe(queue, readSavedStash());
      };
      window.addEventListener("storage", listener);
      return listener;
    }),
    (listener) =>
      Effect.sync(() => {
        if (listener !== null) window.removeEventListener("storage", listener);
      }),
  ).pipe(Effect.asVoid),
);
/** A composer's draft in apps/web's composer drafts: its text, attachments and files. */
const draftStore = (key: string) => ({
  read: () => Option.fromNullishOr(readDraft(key)),
  write: (draft: StoredDraft) => void writeSavedDraft(key, draft),
  remove: Effect.sync(() => void writeSavedDraft(key, null)),
  trySet: (draft: StoredDraft) => Effect.sync(() => writeSavedDraft(key, draft)),
  tryGet: Effect.suspend(() =>
    Option.match(tryReadDraft(key), {
      onNone: () => Effect.fail(new StorageReadError({ key })),
      onSome: (draft) => Effect.succeed(Option.fromNullishOr(draft)),
    }),
  ),
});

// This tab's own draft as of its last read or write of each key: what still matches it was not
// edited here, so a save keeps what other tabs changed since, as apps/web's merge does.
const draftBaselines = new Map<string, StoredDraft | null>();

/** The saved draft under `key`, read synchronously: a composer seeds its first frame with it. */
export const readStoredDraft = (key: string): StoredDraft | null => {
  const draft = Option.getOrNull(draftStore(key).read());
  draftBaselines.set(key, draft);
  return draft;
};

const EMPTY_DRAFT: StoredDraft = { text: "", attachments: [] };

const isEmptyDraft = (draft: StoredDraft) =>
  draft.text.length === 0 && draft.attachments.length === 0;

const hasDraftContent = (draft: StoredDraft | null): draft is StoredDraft =>
  draft !== null &&
  (draft.text.trim().length > 0 || draft.attachments.length > 0 || (draft.files ?? []).length > 0);

// A composer's edits not saved yet, by key: this tab's live draft, as apps/web's store keeps it.
// Each is read only when a close or a save needs it, so typing builds none.
const unsavedDrafts = new Map<string, () => StoredDraft>();

/**
 * Whether the saved draft is unsent work: this tab's own once its edits are saved, else one
 * another tab changed since, as apps/web's hasComposerDraftFromAnotherTab.
 */
const holdsSavedDraft = (key: string) => {
  const unsaved = unsavedDrafts.get(key);
  if (unsaved === undefined) return hasDraftContent(readStoredDraft(key));
  if (hasDraftContent(unsaved())) return true;
  const stored = Option.getOrNull(draftStore(key).read());
  return hasDraftContent(stored) && !Equal.equals(stored, draftBaselines.get(key) ?? null);
};

/** Whether a draft holds anything of the user's that moving or clearing it would lose. */
const holdsDraft = (registry: AtomRegistry.AtomRegistry | null, key: string) =>
  holdsSavedDraft(key) ||
  !isEmptyDraftContext(readDraftContext(key)) ||
  (registry !== null && (hasReviewComments(registry, key) || hasPendingKeys(registry, key)));

const draftImages = (draft: StoredDraft) =>
  draft.attachments.filter((attachment) => attachment.type === "image");

const recordFor = (
  ids: ReadonlySet<string>,
  record: Readonly<Record<string, string>> | undefined,
): Record<string, string> =>
  Object.fromEntries(Object.entries(record ?? {}).filter(([id]) => ids.has(id)));

/**
 * apps/web's mergeComposerDraftStates for one draft: an edit that leaves this tab's images alone
 * keeps the ones another tab added, replaced or removed since this tab last saved.
 */
const withOtherTabsImages = (
  local: StoredDraft,
  baseline: StoredDraft | null,
  stored: StoredDraft | null,
): StoredDraft => {
  if (
    !hasDraftContent(baseline) ||
    !hasDraftContent(local) ||
    !Equal.equals(draftImages(local), draftImages(baseline))
  ) {
    return local;
  }
  const images = stored === null ? [] : draftImages(stored);
  const ownIds = new Set(draftImages(local).map(({ id }) => id));
  const storedIds = new Set(images.map(({ id }) => id));
  const otherIds = new Set(
    local.attachments.filter(({ id }) => !ownIds.has(id)).map(({ id }) => id),
  );
  const merge = (
    own: Record<string, string> | undefined,
    saved: Record<string, string> | undefined,
  ) => {
    const merged = { ...recordFor(otherIds, own), ...recordFor(storedIds, saved) };
    return Object.keys(merged).length === 0 ? undefined : merged;
  };
  const previews = merge(local.previews, stored?.previews);
  const imageBytes = merge(local.imageBytes, stored?.imageBytes);
  const { previews: _, imageBytes: __, ...rest } = local;
  return {
    ...rest,
    attachments: [...local.attachments.filter(({ id }) => !ownIds.has(id)), ...images],
    ...(previews === undefined ? {} : { previews }),
    ...(imageBytes === undefined ? {} : { imageBytes }),
  };
};

/**
 * Until the returned release runs, a page that goes away saves `saved.draft` under `saved.key`,
 * unless a newer draft is stored there. A page kept for back navigation drops the copy on release.
 */
const saveOnPageHide = (saved: { readonly key: string; readonly draft: StoredDraft }) =>
  Effect.sync(() => {
    if (typeof window === "undefined") return Effect.void;
    const store = draftStore(saved.key);
    let wrote = false;
    const onHide = () => {
      if (Option.isSome(store.read())) return;
      store.write(saved.draft);
      // A draft whose images' bytes don't fit is kept without them.
      if (Option.isNone(store.read())) {
        store.write({
          ...saved.draft,
          files: (saved.draft.files ?? []).map(({ dataUrl: _, ...file }) => file),
        });
      }
      wrote = true;
    };
    window.addEventListener("pagehide", onHide);
    return Effect.gen(function* () {
      window.removeEventListener("pagehide", onHide);
      const stored = store.read();
      if (wrote && Option.isSome(stored) && stored.value.text === saved.draft.text) {
        yield* store.remove;
      }
    });
  });

const isRuntimeMode = (mode: string): mode is RuntimeModeValue => KNOWN_RUNTIME_MODES.has(mode);

// The diagnosis resolver: each headline is one marked `msg`, which the view resolves in its locale.
const keepMarked = ((message: string | null | undefined) => message) as M;

/** client-runtime's connection presentation and diagnosis headline, as apps/web's banner shows them. */
const connectionNotice = (
  entry: Environments.EnvironmentEntry,
  state: SupervisorConnectionState,
): ComposerEnvironmentNotices["connection"] => {
  const presented = presentConnectionState(state);
  if (presented.phase === "connected" || presented.phase === "unsupported") return null;
  return {
    environmentId: entry.environmentId,
    label: entry.label,
    phase: presented.phase,
    error: presented.error,
    awaitingApproval: presented.awaitingApproval === true,
    signInMissing: presented.signInMissing === true,
    headline:
      presentConnectionDiagnosis(
        { hostLabel: entry.label, state, via: "direct", relayStatus: null },
        keepMarked,
      )?.headline ?? null,
    // The page's own server cannot be switched off; apps/web offers it for added ones only.
    canDisconnect: !entry.primary,
  };
};

type ShellThread = OrchestrationV2ShellSnapshot["threads"][number];

/**
 * ChatView's limitRecoveryRun: the latest run failed on a usage limit. A continuation refused
 * right after the reset waits for recovery's retry instead, as threadLimitNoticeResetAt reads it.
 */
const limitRecoveryNoticeOf = (thread: ShellThread, nowMs: number): LimitRecoveryNotice | null => {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    thread.latestRunId === null
  ) {
    return null;
  }
  const stoppedAt = DateTime.formatIso(
    thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
  );
  const snoozedUntil = thread.snoozedUntil ? DateTime.formatIso(thread.snoozedUntil) : null;
  const resetAt = usageLimitNoticeResetAt({
    runId: thread.latestRunId,
    resetAt: thread.usageLimitResetAt,
    stoppedAtMs: Date.parse(stoppedAt),
    recovery: thread.limitRecovery,
    snoozedUntilMs: snoozedUntil === null ? null : Date.parse(snoozedUntil),
    nowMs,
  });
  return {
    runId: thread.latestRunId,
    errorCode: thread.lastErrorCode ?? null,
    resetAt,
    ...(resetAt !== (thread.usageLimitResetAt ?? null) ? { isRetry: true } : {}),
    stoppedAt,
    settled: thread.settledOverride === "settled",
    requestPending: thread.pendingRuntimeRequest !== null,
    snoozedUntil,
    recovery: thread.limitRecovery ?? null,
  };
};

/** apps/web's formatProviderDriverKindLabel: `claudeAgent` reads "Claude Agent". */
const formatProviderDriverKindLabel = (driver: string) =>
  driver
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());

/** apps/web's getIncompatibleVersion. */
const incompatibleVersion = (status: ServerProvider) => {
  const compatibility = status.compatibilityAdvisory;
  if (status.status === "error" && status.auth.status === "unauthenticated") return null;
  return compatibility?.status === "broken" ||
    (status.status === "ready" && compatibility?.status === "unsupported")
    ? compatibility
    : null;
};

/** apps/web's getProviderStatusBannerKey. */
const providerStatusKey = (status: ServerProvider): string | null => {
  if (status.status === "disabled") return null;
  const incompatible = incompatibleVersion(status);
  if (incompatible) {
    return [
      status.instanceId,
      incompatible.status,
      status.version ?? "",
      incompatible.message ?? "",
    ].join("\u0000");
  }
  if (status.status === "ready") return null;
  // Antigravity validates credentials at session start; unknown restart auth is not failure.
  if (
    status.driver === "antigravity" &&
    status.installed &&
    status.status === "warning" &&
    status.auth.status === "unknown"
  ) {
    return null;
  }
  return [status.instanceId, status.status, status.auth.status, status.message ?? ""].join(
    "\u0000",
  );
};

const hasProviderSetup = (status: ServerProvider) =>
  status.driver === "antigravity" ||
  status.setup?.canAuthenticate === true ||
  status.setup?.canInstall === true;

/** apps/web's getProviderStatusMessage, left marked for the view's locale. */
const providerStatusMessage = (status: ServerProvider, providerName: string): string => {
  if (
    status.auth.status !== "unauthenticated" &&
    status.compatibilityAdvisory?.status === "broken" &&
    status.compatibilityAdvisory.message
  ) {
    return status.compatibilityAdvisory.message;
  }
  if (status.message) return status.message;
  if (!status.installed && hasProviderSetup(status)) {
    return asText(
      msg`Open provider setup to install ${{ provider: formatProviderDriverKindLabel(status.driver) }} on this environment.`,
    );
  }
  if (status.auth.status === "unauthenticated") {
    if (hasProviderSetup(status)) {
      return status.driver === "antigravity"
        ? msg("Open provider setup to sign in with Google.")
        : msg("Open provider setup to sign in.");
    }
    return msg("Sign in via the CLI to authenticate again.");
  }
  return status.status === "ready"
    ? msg("No models are available for this provider.")
    : status.status === "error"
      ? asText(msg`${{ provider: providerName }} provider is unavailable.`)
      : asText(msg`${{ provider: providerName }} provider has limited availability.`);
};

const providerStatusNoticeOf = (
  environmentId: EnvironmentId,
  status: ServerProvider,
  welcome: {
    readonly canManage: boolean;
    readonly guided: boolean;
    readonly computer: string | null;
  },
): ProviderStatusNotice | null => {
  const key = providerStatusKey(status);
  if (key === null) return null;
  const providerName = status.displayName?.trim() || formatProviderDriverKindLabel(status.driver);
  const incompatible = incompatibleVersion(status);
  const unauthenticated = status.status === "error" && status.auth.status === "unauthenticated";
  return {
    key: `${environmentId}\u0000${key}`,
    instanceId: status.instanceId,
    providerName,
    kind: unauthenticated
      ? "unauthenticated"
      : incompatible
        ? incompatible.status === "broken"
          ? "broken"
          : "unsupported"
        : "status",
    version: status.version ?? "",
    variant:
      incompatible?.status !== "broken" && (status.status === "warning" || incompatible !== null)
        ? "warning"
        : "error",
    status: status.status,
    message: incompatible?.message ?? providerStatusMessage(status, providerName),
    hasSetup: hasProviderSetup(status),
    welcomeSetup: welcome.canManage ? welcomeSetupFor(status) : null,
    welcomeGuided: welcome.guided,
    environmentId,
    computer: welcome.computer,
  };
};

const NO_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

const sameNotices = (a: ComposerEnvironmentNotices, b: ComposerEnvironmentNotices) =>
  JSON.stringify(a) === JSON.stringify(b);

const catalogSkill = (skill: ServerProvider["skills"][number]) => ({
  name: skill.name,
  path: skill.path,
  enabled: skill.enabled,
  ...(skill.displayName ? { displayName: skill.displayName } : {}),
  ...(skill.description ? { description: skill.description } : {}),
  ...(skill.shortDescription ? { shortDescription: skill.shortDescription } : {}),
  ...(skill.scope ? { scope: skill.scope } : {}),
  ...(skill.userInvocable === undefined ? {} : { userInvocable: skill.userInvocable }),
});

const catalogSlashCommand = (command: ServerProvider["slashCommands"][number]) => ({
  name: command.name,
  ...(command.description ? { description: command.description } : {}),
  ...(command.input?.hint ? { hint: command.input.hint } : {}),
});

/** apps/web's isProviderInstancePickerReady: a failed or late check keeps earlier models offered. */
const isPickerReady = (provider: ServerProvider): boolean => {
  if (!provider.enabled || provider.availability === "unavailable") return false;
  if (provider.status === "ready") return true;
  // A warning still offers the models of sub-providers that report no problem of their own.
  if (provider.status === "warning") {
    const usable = new Set(
      provider.subProviders?.flatMap((subProvider) =>
        subProvider.unavailableReason === undefined ? [subProvider.name] : [],
      ),
    );
    if (
      provider.models.some(
        (model) => model.subProvider !== undefined && usable.has(model.subProvider),
      )
    ) {
      return true;
    }
  }
  if (provider.subProviders !== undefined) return false;
  if (provider.modelsRetained === true) return true;
  return (
    provider.status === "warning" &&
    provider.installed &&
    provider.auth.status === "authenticated" &&
    provider.models.length > 0
  );
};

/** apps/web's describeUnavailableInstance, left marked for the view's locale. */
const unavailableLabel = (provider: ServerProvider, label: string): string => {
  const available = provider.availability !== "unavailable";
  if ((!provider.enabled && available) || provider.status === "disabled") {
    return asText(msg`${{ label }}: Disabled in settings.`);
  }
  if (provider.status === "ready" && available) return label;
  const message = provider.message?.trim();
  if (message) {
    return asText(
      provider.status === "error"
        ? msg`${{ label }}: Unavailable. ${{ message }}`
        : provider.status === "warning"
          ? msg`${{ label }}: Limited. ${{ message }}`
          : msg`${{ label }}: Not ready. ${{ message }}`,
    );
  }
  return asText(
    provider.status === "error"
      ? msg`${{ label }}: Unavailable.`
      : provider.status === "warning"
        ? msg`${{ label }}: Limited.`
        : msg`${{ label }}: Not ready.`,
  );
};

/** A server provider as the composer's catalog carries it. */
export function catalogProviderFromServer(provider: ServerProvider): ComposerCatalogProvider {
  const displayName = provider.displayName ?? provider.driver;
  const pickerReady = isPickerReady(provider);
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName,
    supportedRuntimeModes: (provider.supportedRuntimeModes ?? []).filter(isRuntimeMode),
    showInteractionModeToggle: provider.showInteractionModeToggle !== false,
    enabled: provider.enabled,
    pickerReady,
    ...(pickerReady ? {} : { unavailableLabel: unavailableLabel(provider, displayName) }),
    // apps/web's shouldOfferModelPickerSetup; the server lists no model it can't run.
    offersSetup:
      provider.enabled &&
      provider.status !== "disabled" &&
      hasProviderSetup(provider) &&
      (!pickerReady ||
        !provider.installed ||
        provider.auth.status === "unauthenticated" ||
        provider.models.length === 0),
    statusMessage: providerStatusMessage(
      provider,
      provider.displayName?.trim() || formatProviderDriverKindLabel(provider.driver),
    ),
    ...(provider.subProviders === undefined ? {} : { subProviders: provider.subProviders }),
    ...(provider.updateRequiredModels === undefined
      ? {}
      : { updateRequiredModels: provider.updateRequiredModels }),
    ...(provider.versionAdvisory === undefined
      ? {}
      : { versionAdvisory: provider.versionAdvisory }),
    models: provider.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      ...(model.shortName ? { shortName: model.shortName } : {}),
      ...(model.subProvider ? { subProvider: model.subProvider } : {}),
      ...(model.badge === undefined ? {} : { badge: model.badge }),
      ...(model.notice ? { notice: model.notice } : {}),
      ...(model.supportsAudioInput === true ? { supportsAudioInput: true } : {}),
      descriptors: model.capabilities?.optionDescriptors ?? [],
    })),
    skills: provider.skills.map(catalogSkill),
    slashCommands: provider.slashCommands.map(catalogSlashCommand),
    workspaces: (provider.workspaceSnapshots ?? []).map((snapshot) => ({
      cwd: snapshot.cwd,
      skills: snapshot.skills.map(catalogSkill),
      slashCommands: snapshot.slashCommands.map(catalogSlashCommand),
    })),
  };
}

/**
 * apps/web's environmentFileAttachmentBytes: the largest file this client may upload now. Past the
 * usual cap only on a direct route (this machine or Tailscale), which the server checks too.
 */
export const fileAttachmentMaxBytes = (
  advertised: ServerConfig["environment"]["capabilities"]["fileAttachments"],
  connection: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null,
): number | null =>
  advertised === undefined
    ? null
    : directFileAttachmentUploadBytes(
        advertised.maxUploadBytes,
        isDirectUploadConnection(connection, advertised.tailscalePeer),
      );

const catalogFromConfig = (
  config: ServerConfig,
  connection: PreparedConnection | null,
): ComposerCatalog => ({
  providers: config.providers.map(catalogProviderFromServer),
  freshContextSupported: config.environment.capabilities.freshContext === true,
  fileAttachmentMaxBytes: fileAttachmentMaxBytes(
    config.environment.capabilities.fileAttachments,
    connection,
  ),
  indirectUploadRoute: indirectUploadRoute(
    connection,
    config.environment.capabilities.fileAttachments?.tailscalePeer,
  ),
  multipleModelsSupported: config.environment.capabilities.requiredWorktreeBootstrap === true,
  environmentId: config.environment.environmentId,
  serverVersion: config.environment.serverVersion ?? null,
  keybindings: config.keybindings,
});

/** Context records for the mentions, attachments, annotations and excerpts the text still links to. */
export function messageContext(
  text: string,
  environmentId: EnvironmentId,
  mentions: ReadonlyArray<ThreadMention>,
  attachments: ReadonlyArray<UploadedAttachment> = [],
  annotations: ReadonlyArray<CitedContextRecord> = [],
  replyTo?: ResponseContextRecord,
) {
  if (
    mentions.length === 0 &&
    attachments.length === 0 &&
    annotations.length === 0 &&
    replyTo === undefined
  ) {
    return {};
  }
  const linked = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  // apps/web's buildMessageContext records every image, chip or not.
  const images = attachments.flatMap((attachment) =>
    attachment.type === "image" ? [attachmentContextId(attachment)] : [],
  );
  const records = [
    ...mentions
      .map((mention) =>
        threadContextRecord(
          { environmentId: mention.environmentId ?? environmentId, threadId: mention.threadId },
          mention.title,
        ),
      )
      .filter((record) => linked.has(record.contextId)),
    ...attachmentContextRecords(
      text,
      attachments,
      // An annotation's screenshot travels with the annotation, without a reference of its own.
      [
        ...images,
        ...annotations.flatMap((record) =>
          record.kind === "preview-annotation" &&
          record.screenshotContextId !== undefined &&
          linked.has(record.contextId)
            ? [record.screenshotContextId]
            : [],
        ),
      ],
    ),
    ...annotations.filter((record) => linked.has(record.contextId)),
    // apps/web's buildMessageContext: the reply goes even if its reference left the text.
    ...(replyTo === undefined ? [] : [replyTo]),
  ];
  return records.length > 0 ? { context: { version: 1 as const, records } } : {};
}

interface VoiceCapture {
  /** Null only while the microphone opens. */
  recording: Microphone.MicrophoneRecording | null;
  readonly chunks: Array<Float32Array>;
  readonly transcription: SpeechTranscriptionOptions;
  /** The environment that transcribes it; null is this service's own. */
  readonly transcriber: EnvironmentId | null;
  readonly cloud: CloudVoiceTarget | null;
  /** Aborts the live stream when the recording is dropped rather than finished. */
  readonly abort: AbortController;
  live: ReturnType<typeof openSpeechStream> | null;
}

interface KeptRecording {
  readonly id: string;
  readonly pcm: Uint8Array;
  readonly transcription: SpeechTranscriptionOptions;
  readonly transcriber: EnvironmentId | null;
  readonly cloud: CloudVoiceTarget | null;
}

const stopCapture = (capture: VoiceCapture) => capture.recording?.stop ?? Effect.void;

/** apps/web's PCM worklet meter: RMS ×4, rising fast and falling slower. */
const nextLevel = (level: number, samples: Float32Array, sampleRate: number) => {
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  const target = Math.min(1, Math.sqrt(energy / Math.max(1, samples.length)) * 4);
  const decay = Math.exp(-samples.length / sampleRate / (target > level ? 0.075 : 0.2));
  return target + (level - target) * decay;
};

/** 16 kHz mono float32 PCM, the format the server's transcriber reads. */
const pcmBytes = (chunks: ReadonlyArray<Float32Array>) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const samples = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  return new Uint8Array(samples.buffer);
};

const toChatAttachments = (attachments: ReadonlyArray<UploadedAttachment>): Array<ChatAttachment> =>
  attachments.map((att) => {
    const base = {
      id: att.id,
      name: att.name,
      mimeType: att.mimeType,
      sizeBytes: att.sizeBytes,
    };
    const snapShot = snapShotSourceOf(att);
    // apps/web's getUploadedAttachments: a capture's source on its image, a long paste's on its file.
    return att.type === "image"
      ? { ...base, type: "image" as const, ...(snapShot === undefined ? {} : { source: snapShot }) }
      : {
          ...base,
          type: "file" as const,
          ...(isPastedTextAttachment(att) ? { source: { _tag: "pasted-text" as const } } : {}),
        };
  });

/** apps/web's send text: a message with only attachments still gives the provider a prompt. */
const sendText = (text: string, attachments: ReadonlyArray<UploadedAttachment>) =>
  text.trim().length === 0 && attachments.length > 0 ? ATTACHMENT_ONLY_BOOTSTRAP_PROMPT : text;

const toModelSelection = (
  provider: string,
  model: string,
  options: ReadonlyArray<ModelOptionSelection>,
) => ({
  instanceId: ProviderInstanceId.make(provider),
  model,
  ...(options.length > 0 ? { options: [...options] } : {}),
});

export const makeStashEntry = Effect.fn("ComposerApi.makeStashEntry")(function* (input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<UploadedAttachment>;
  readonly previews?: Readonly<Record<string, string>> | undefined;
  readonly files?: ReadonlyArray<StoredDraftFile> | undefined;
  readonly context?: DraftContext | undefined;
  readonly secretEnvironmentId?: EnvironmentId | undefined;
}) {
  const id = yield* nextId("stash");
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  return {
    id,
    createdAt,
    text: input.text,
    attachments: [...input.attachments],
    ...(input.previews === undefined ? {} : { previews: { ...input.previews } }),
    ...(input.files === undefined ? {} : { files: [...input.files] }),
    ...(input.context === undefined ? {} : { context: input.context }),
    ...(input.secretEnvironmentId === undefined
      ? {}
      : { secretEnvironmentId: input.secretEnvironmentId }),
  };
});

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const uploads = yield* AttachmentUploads.AttachmentUploads;
  const microphone = yield* Microphone.Microphone;
  const speechPrewarm = yield* SpeechPrewarm.SpeechPrewarm;
  // Held sends outlive their composer, so they run in the service's own scope.
  const scope = yield* Effect.scope;
  // apps/web's sendingDraftsByThreadKey: sends the server has not answered yet, by thread key.
  const sending = new Map<string, number>();
  const environments = yield* Environments.Environments;
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  const threadOpens = yield* ThreadOpens;
  const threads = yield* Effect.serviceOption(EnvironmentThreads.EnvironmentThreads);

  // The composer saves once typing pauses, so each save is one write. An emptied draft leaves
  // nothing behind. Answers whether storage kept it.
  const writeDraft = (key: string, draft: StoredDraft) =>
    isEmptyDraft(draft) ? Effect.as(draftStore(key).remove, true) : draftStore(key).trySet(draft);

  /**
   * Writes what this tab changed since its last read or write of `key` over what other tabs
   * saved since. When the saved draft can't be read, nothing is written: the next save retries
   * rather than overwrite another tab's draft unseen, as apps/web's.
   */
  const mergedDraft = Effect.fn("ComposerApi.mergedDraft")(
    function* (key: string, draft: StoredDraft) {
      const baseline = draftBaselines.get(key);
      if (baseline === undefined) return Option.some(draft);
      if (Equal.equals(draft, baseline ?? EMPTY_DRAFT)) return Option.none();
      const stored = yield* draftStore(key).tryGet;
      return Option.some(withOtherTabsImages(draft, baseline, Option.getOrNull(stored)));
    },
    Effect.catchTags({ StorageReadError: () => Effect.succeedNone }),
  );

  const saveDraft = Effect.fn("ComposerApi.saveDraft")(function* (key: string, draft: StoredDraft) {
    unsavedDrafts.delete(key);
    const merged = yield* mergedDraft(key, draft);
    if (Option.isNone(merged)) return;
    if (yield* writeDraft(key, merged.value))
      draftBaselines.set(key, isEmptyDraft(draft) ? null : draft);
  });

  // One for the app, as apps/web's store has one: a refused save warns once until a save lands.
  let warnNow = false;
  const reportDraftSave = createDraftSaveReporter(() => {
    warnNow = true;
  });
  const reported = (saved: boolean) => {
    warnNow = false;
    reportDraftSave(saved);
    return { saved, warn: warnNow };
  };

  const persistDraft = Effect.fn("ComposerApi.persistDraft")(function* (
    key: string,
    draft: StoredDraft,
  ) {
    const unsaved = unsavedDrafts.get(key);
    if (unsaved !== undefined && Equal.equals(unsaved(), draft)) unsavedDrafts.delete(key);
    const merged = yield* mergedDraft(key, draft);
    if (Option.isNone(merged)) return { unsaved: [], saved: true, warn: false };
    const saved = (written: StoredDraft) =>
      Effect.tap(writeDraft(key, written), (kept) =>
        Effect.sync(() => {
          if (kept) draftBaselines.set(key, isEmptyDraft(draft) ? null : draft);
        }),
      );
    const withBytes = (merged.value.files ?? []).filter((file) => file.dataUrl !== undefined);
    const kept = yield* saved(merged.value);
    if (kept || withBytes.length === 0) return { unsaved: [], ...reported(kept) };
    // A new picture that doesn't fit is dropped quietly; only the text alone failing warns.
    const textKept = yield* saved({
      ...merged.value,
      files: (merged.value.files ?? []).map(({ dataUrl: _, ...file }) => file),
    });
    return { unsaved: withBytes.map((file) => file.id), ...reported(textKept) };
  });

  const notices = (environmentId: EnvironmentId) => {
    const entry = environments.entries.pipe(
      Stream.map((list) => list.find((item) => item.environmentId === environmentId) ?? null),
    );
    // LiveComposerNotices adds the server update from the app's UpdateFleet.
    const serverUpdate = Stream.succeed<ComposerEnvironmentNotices["serverUpdate"]>(null);
    const connection = entry.pipe(
      Stream.changesWith((a, b) => a?.environmentId === b?.environmentId && a?.label === b?.label),
      Stream.switchMap((item) =>
        item === null
          ? Stream.succeed(null)
          : environments.connectionState(item.environmentId).pipe(
              Stream.map((state) => connectionNotice(item, state)),
              // Removed while shown: no notice until the entry stream drops it.
              Stream.catchTag("EnvironmentNotRegisteredError", () => Stream.empty),
            ),
      ),
    );
    return Stream.zipLatest(connection, serverUpdate).pipe(
      Stream.map(([connection, update]) => ({ connection, serverUpdate: update })),
      Stream.changesWith(sameNotices),
    );
  };

  // Rebuilt only when the providers or the environment change.
  const catalog: Stream.Stream<ComposerCatalog> = Stream.unwrap(
    Effect.map(rpc.environmentId, servers.config),
  ).pipe(
    Stream.filter((config): config is ServerConfig => config !== null),
    Stream.changesWith(
      (previous, next) =>
        previous.providers === next.providers &&
        previous.environment === next.environment &&
        previous.keybindings === next.keybindings,
    ),
    Stream.mapEffect((config) =>
      environments
        .prepared(config.environment.environmentId)
        .pipe(Effect.map((prepared) => catalogFromConfig(config, Option.getOrNull(prepared)))),
    ),
  );

  const readStash = Effect.sync((): ReadonlyArray<StashEntry> => readSavedStash());
  const stashWrites = yield* PubSub.unbounded<ReadonlyArray<StashEntry>>();
  const writeStash = (entries: ReadonlyArray<StashEntry>) =>
    Effect.sync(() => writeSavedStash(entries)).pipe(
      Effect.andThen(PubSub.publish(stashWrites, entries)),
      Effect.as(entries),
    );
  const stash = Stream.unwrap(
    Effect.map(PubSub.subscribe(stashWrites), (writes) =>
      Stream.concat(
        Stream.fromEffect(readStash),
        Stream.merge(Stream.fromSubscription(writes), otherTabStash),
      ),
    ),
  );

  /**
   * apps/web's send-time check: every attachment must still be on the server. One that expired
   * and that this page can upload again takes its new id, in the attachments and in the text.
   */
  const checkAttachments = Effect.fn("ComposerApi.checkAttachments")(function* <
    I extends { readonly text: string; readonly attachments: ReadonlyArray<UploadedAttachment> },
  >(input: I) {
    if (input.attachments.length === 0) return input;
    const environmentId = yield* rpc.environmentId;
    const renamed = yield* uploads.prepareSend(environmentId, input.attachments);
    if (renamed.size === 0) return input;
    const references = new Map<string, string>();
    const attachments = input.attachments.map((attachment) => {
      const next = renamed.get(attachment.id);
      if (next === undefined) return attachment;
      const moved = { ...attachment, id: ChatAttachmentId.make(next) };
      references.set(attachmentContextId(attachment), attachmentReference(moved));
      return moved;
    });
    const text = replaceComposerContextReferences(
      input.text,
      (occurrence) => references.get(occurrence.contextId) ?? occurrence.source,
    );
    return { ...input, text, attachments };
  });

  // App provides it above every composer (the star prompt counts sends); tests may leave it out.
  const recordPromptSent = (environmentId: EnvironmentId) =>
    Effect.serviceOption(PromptsSent).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (sent) => sent.record(environmentId),
        }),
      ),
    );

  /** apps/web persistThreadSettingsForNextTurn, in its order; each step stops the send on failure. */
  const persistNextTurn = Effect.fn("ComposerApi.persistNextTurn")(function* (
    threadId: ThreadId,
    next: SendPromptInput["nextTurn"],
  ) {
    if (next === undefined) return;
    if (next.branch !== undefined) {
      yield* rpc.run(
        Operations.updateThreadMetadata({ threadId, branch: next.branch, worktreePath: null }),
      );
    }
    if (next.runtimeMode !== undefined) {
      yield* rpc.run(Operations.setThreadRuntimeMode({ threadId, runtimeMode: next.runtimeMode }));
    }
    if (next.interactionMode !== undefined) {
      yield* rpc.run(
        Operations.setThreadInteractionMode({ threadId, interactionMode: next.interactionMode }),
      );
    }
  });

  const setRuntimeMode = Effect.fn("ComposerApi.setRuntimeMode")(function* (input: {
    readonly threadId: ThreadId;
    readonly runtimeMode: RuntimeModeValue;
  }) {
    const client = yield* rpc.client;
    const commandId = yield* nextCommandId;
    yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
      type: "thread.runtime-mode.set",
      commandId,
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
    }).pipe(
      Effect.mapError((cause) => new ComposerRequestError({ operation: "setRuntimeMode", cause })),
    );
  });

  /**
   * `turn` gives the message its ids and sends it once: a side chat's message is never resent,
   * and `failed` hears why its send failed, before the failure is wrapped.
   */
  // apps/web's command atoms report a send its closed session interrupted as a failed result,
  // which isAtomCommandOutcomeUnknown reads as one that may have landed. An interrupt here would
  // end the send silently, so it fails the same way.
  const lostReplyFails = <A, E, R>(send: Effect.Effect<A, E, R>) =>
    Effect.flatMap(
      Effect.exit(send),
      (exit): Effect.Effect<A, E | EnvironmentRpcUnavailableError> =>
        Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
          ? Effect.gen(function* () {
              const environmentId = yield* rpc.environmentId;
              const entries = yield* Stream.runHead(environments.entries);
              const host =
                Option.getOrUndefined(entries)?.find(
                  (entry) => entry.environmentId === environmentId,
                )?.label ?? environmentId;
              return yield* new EnvironmentRpcUnavailableError({
                environmentId,
                outcomeUnknown: true,
                ...translatableMessage(
                  msg`The connection to ${{ host }} was lost before it answered.`,
                ),
              });
            })
          : exit,
    );

  const dispatchPrompt = Effect.fn("ComposerApi.sendPrompt")(function* (
    sent: SendPromptInput,
    turn?: {
      readonly commandId: CommandId;
      readonly messageId: MessageId;
      readonly failed: (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
    },
  ) {
    const input = yield* checkAttachments(sent);
    // apps/web's sendTurn: a reply lost with the socket is resent twice on the new one; the server
    // replays an accepted command id from its receipt.
    const send = (command: Parameters<typeof Operations.dispatchMessage>[0]) =>
      lostReplyFails(rpc.run(Operations.dispatchMessage(command, turn === undefined)));
    const modelSelection = toModelSelection(input.provider, input.model, input.modelOptions);
    yield* persistNextTurn(input.threadId, input.nextTurn).pipe(
      Effect.mapError((cause) => new ComposerRequestError({ operation: "sendPrompt", cause })),
    );
    if (input.compactFirst) {
      yield* send({
        type: "message.dispatch",
        commandId: yield* nextCommandId,
        threadId: input.threadId,
        messageId: yield* nextMessageId,
        createdBy: "user",
        creationSource: "web",
        text: "/compact",
        attachments: [],
        idleCompaction: "onReturn",
        modelSelection,
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      }).pipe(
        Effect.mapError((cause) => new ComposerRequestError({ operation: "compact", cause })),
      );
    }
    const commandId = turn?.commandId ?? (yield* nextCommandId);
    const messageId = turn?.messageId ?? (yield* nextMessageId);
    const environmentId = yield* rpc.environmentId;
    const queued = input.dispatchMode === "queue" || input.compactFirst;
    // The host can finish a message's run, or queue it, before its dispatch reply arrives. Either
    // proves the host took the message, so the send settles instead of holding the composer and
    // queue. Auto and Steer can restart a turn, so only a queued run confirms them.
    const hostTookIt = Option.match(threads, {
      onNone: () => Effect.never,
      onSome: (environmentThreads) =>
        environmentThreads.changes({ environmentId, threadId: input.threadId }).pipe(
          Stream.filter((state) =>
            Option.exists(state.data, (thread) =>
              thread.runs.some(
                (run) =>
                  run.userMessageId === messageId &&
                  (run.completedAt !== null ||
                    ((queued || run.status === "queued") &&
                      thread.messages.some(
                        (message) => message.id === messageId && message.runId === run.id,
                      ))),
              ),
            ),
          ),
          Stream.runHead,
          Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: () => Effect.void })),
        ),
    });
    const dispatched = send({
      ...messageContext(
        input.text,
        environmentId,
        input.threadMentions,
        input.attachments,
        input.annotations,
        input.replyTo,
      ),
      type: "message.dispatch",
      commandId,
      threadId: input.threadId,
      messageId,
      createdBy: "user",
      creationSource: "web",
      text: sendText(input.text, input.attachments),
      attachments: toChatAttachments(input.attachments),
      ...(input.titleSeed === undefined ? {} : { titleSeed: input.titleSeed }),
      modelSelection,
      ...(input.freshContext ? { freshContext: true } : {}),
      // apps/web's startThreadTurn: an unqueued message names how it meets a running turn, and
      // the host reads a missing intent as a plain start.
      ...(queued ? {} : { deliveryIntent: input.dispatchMode === "steer" ? "steer" : "auto" }),
      // After a compaction the message waits for it instead of steering it.
      dispatchMode: queued ? { type: "queue_after_active" } : { type: "start_immediately" },
    }).pipe(
      Effect.onError((cause) => turn?.failed(cause) ?? Effect.void),
      Effect.mapError((cause) => new ComposerRequestError({ operation: "sendPrompt", cause })),
    );
    yield* Effect.raceFirst(dispatched, hostTookIt);
    yield* uploads.claim(input.attachments.map((attachment) => attachment.id));
    yield* recordPromptSent(environmentId);
  });
  const sendPrompt = (input: SendPromptInput) => dispatchPrompt(input);

  const sendWhenUploaded = Effect.fn("ComposerApi.sendWhenUploaded")(function* (
    input: SendPromptInput,
    waitFor: ReadonlyArray<{
      readonly id: string;
      readonly type: "image" | "file";
      readonly replaces: ReadonlyArray<string>;
    }>,
    settle: (failure: string | null) => Effect.Effect<void>,
    keepSaved?: { readonly key: string; readonly draft: StoredDraft },
  ) {
    const send = Effect.gen(function* () {
      const landed = yield* Effect.forEach(waitFor, (held) =>
        uploads.await(held.id).pipe(
          Effect.map((uploaded): UploadedAttachment => ({
            type: uploaded.type,
            id: ChatAttachmentId.make(uploaded.id),
            name: uploaded.name,
            mimeType: uploaded.mimeType,
            sizeBytes: uploaded.sizeBytes,
          })),
        ),
      );
      const references = new Map<string, string>();
      waitFor.forEach((held, index) => {
        const attachment = landed[index];
        if (attachment === undefined) return;
        for (const contextId of held.replaces) {
          references.set(contextId, attachmentReference(attachment));
        }
      });
      const text = replaceComposerContextReferences(
        input.text,
        (occurrence) => references.get(occurrence.contextId) ?? occurrence.source,
      );
      yield* sendPrompt({ ...input, text, attachments: [...input.attachments, ...landed] });
    });
    const release = keepSaved === undefined ? Effect.void : yield* saveOnPageHide(keepSaved);
    yield* send.pipe(
      Effect.match({ onSuccess: () => null, onFailure: composerErrorText }),
      Effect.ensuring(release),
      Effect.flatMap(settle),
      Effect.forkIn(scope),
    );
  });

  const launchThread = Effect.fn("ComposerApi.launchThread")(function* (
    launched: LaunchThreadInput,
    mintedThreadId?: ThreadId,
  ) {
    const input = yield* checkAttachments(launched);
    const client = yield* rpc.client;
    const commandId = yield* nextCommandId;
    const threadId = mintedThreadId ?? (yield* nextThreadId);
    // apps/web's title seed: the prompt, else "Attached image" or the file, until one is generated.
    const title = Operations.deriveThreadTitleSeed(
      { text: input.text, attachments: input.attachments },
      messagesFor(input.locale),
    );
    const environmentId = yield* rpc.environmentId;
    const result = yield* client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
      commandId,
      creationSource: "web",
      threadId,
      projectId: input.projectId,
      title,
      generateTitle: input.text.trim().length > 0 || input.attachments.length > 0,
      modelSelection: toModelSelection(input.provider, input.model, input.modelOptions),
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      workspaceStrategy: input.workspace,
      ...(input.group === undefined ? {} : { group: input.group }),
      ...(input.text.trim().length > 0 || input.attachments.length > 0
        ? {
            initialMessage: {
              text: sendText(input.text, input.attachments),
              attachments: toChatAttachments(input.attachments),
              ...messageContext(input.text, environmentId, input.threadMentions, input.attachments),
            },
          }
        : {}),
    }).pipe(
      Effect.mapError((cause) => new ComposerRequestError({ operation: "launchThread", cause })),
    );
    yield* uploads.claim(input.attachments.map((attachment) => attachment.id));
    yield* recordPromptSent(environmentId);
    return result.threadId;
  });

  const draftRefOf = (ref: VcsRef): DraftRef => ({
    name: ref.name,
    current: ref.current,
    isRemote: ref.isRemote ?? false,
    isDefault: ref.isDefault,
    worktreePath: ref.worktreePath,
  });

  const listDraftRefs = (cwd: string, query?: string) =>
    rpc.client.pipe(
      Effect.flatMap((client) =>
        client[WS_METHODS.vcsListRefs](query === undefined ? { cwd } : { cwd, query, limit: 10 }),
      ),
      Effect.map((result) => result.refs.map(draftRefOf)),
      Effect.orElseSucceed((): ReadonlyArray<DraftRef> => []),
      Effect.withSpan("ComposerApi.listDraftRefs"),
    );

  const listDraftRefPage = (cwd: string, cursor: number, query?: string) =>
    rpc.client.pipe(
      Effect.flatMap((client) =>
        client[WS_METHODS.vcsListRefs]({
          cwd,
          ...(cursor === 0 ? {} : { cursor }),
          ...(query ? { query } : {}),
        }),
      ),
      Effect.map((result): DraftRefPage => ({
        refs: result.refs.map(draftRefOf),
        nextCursor: result.nextCursor,
        totalCount: result.totalCount,
      })),
      Effect.orElseSucceed(() => null),
      Effect.withSpan("ComposerApi.listDraftRefPage"),
    );

  const previousWorktree = (projectId: ProjectId) =>
    Stream.unwrap(Effect.map(rpc.environmentId, shells.changes)).pipe(
      Stream.filterMap((state) => Result.fromOption(state.snapshot, () => undefined)),
      Stream.map((snapshot) => previousWorktreeOf(snapshot, projectId)),
      Stream.changesWith((a, b) => a?.worktreePath === b?.worktreePath && a?.branch === b?.branch),
    );

  const tracksFolders = (projectId: ProjectId) =>
    Stream.unwrap(Effect.map(rpc.environmentId, shells.changes)).pipe(
      Stream.filterMap((state) => Result.fromOption(state.snapshot, () => undefined)),
      Stream.map(
        (snapshot) =>
          (snapshot.projects.find((project) => project.id === projectId)?.trackedFolders?.length ??
            0) > 0,
      ),
      Stream.changes,
    );

  const ensureScratchProject = rpc.client.pipe(
    Effect.flatMap((client) => client[WS_METHODS.projectsEnsureScratch]({})),
    Effect.map((result) => result.projectId),
    Effect.mapError((cause) => new ComposerRequestError({ operation: "ensureScratch", cause })),
    Effect.withSpan("ComposerApi.ensureScratchProject"),
  );

  // apps/web ranks `@` thread mentions over the synced shell, as the command palette does.
  // Scoping the shell's threads is cached per snapshot, so a keystroke only ranks.
  let scoped: {
    readonly snapshot: OrchestrationV2ShellSnapshot;
    readonly shells: ReadonlyArray<ComposerThreadCandidate>;
  } | null = null;
  const searchThreads = Effect.fn("ComposerApi.searchThreads")(function* (
    query: string,
    excludeThreadId?: ThreadId,
  ) {
    const environmentId = yield* rpc.environmentId;
    const now = yield* Clock.currentTimeMillis;
    const snapshot = Option.flatMap(
      yield* Stream.runHead(shells.changes(environmentId)),
      (state) => state.snapshot,
    );
    if (Option.isNone(snapshot)) return [];
    if (scoped?.snapshot !== snapshot.value) {
      scoped = {
        snapshot: snapshot.value,
        shells: snapshot.value.threads.map((thread) => scopeThreadShell(environmentId, thread)),
      };
    }
    const trimmed = query.trim();
    const before = snapshot.value.olderSettled?.before;
    // Older settled threads are left out of the shell; apps/web fetches their rows by title and
    // ranks them with the rest.
    const older =
      before === undefined || trimmed.length < 2
        ? []
        : yield* rpc.client.pipe(
            Effect.flatMap((client) =>
              client[ORCHESTRATION_V2_WS_METHODS.searchThreads]({
                query: trimmed,
                olderSettledBefore: before,
                titlesOnly: true,
              }),
            ),
            Effect.map((result) =>
              (result.threads ?? []).map((thread) => scopeThreadShell(environmentId, thread)),
            ),
            Effect.orElseSucceed(() => []),
          );
    const shellList = older.length === 0 ? scoped.shells : [...scoped.shells, ...older];
    return matchComposerThreadItems({
      shells: shellList,
      environmentId,
      linkedEnvironments: NO_LINKED_ENVIRONMENTS,
      excludeThreadId: excludeThreadId === undefined ? null : excludeThreadId,
      query,
      now,
      threadOpens,
    }).map((item) => {
      // matchComposerThreadItems lists a side chat only when it is this thread's own.
      const sideChat =
        shellList.find((shell) => shell.id === item.thread.threadId)?.lineage.sideChat === true;
      return {
        threadId: item.thread.threadId,
        title: item.label,
        ...(sideChat ? { sideChat: true } : {}),
        ...(item.matchedByTypo ? { matchedByTypo: true } : {}),
      };
    });
  });

  const searchProjects = Effect.fn("ComposerApi.searchProjects")(function* (query: string) {
    const environmentId = yield* rpc.environmentId;
    const snapshot = Option.flatMap(
      yield* Stream.runHead(shells.changes(environmentId)),
      (state) => state.snapshot,
    );
    if (Option.isNone(snapshot)) return [];
    const config = Option.getOrNull(yield* Stream.runHead(servers.config(environmentId)));
    const scratchRoot = config?.scratchWorkspaceRoot ?? null;
    return matchComposerProjectItems({
      projects: snapshot.value.projects.map((project) => ({
        ...project,
        environmentId,
        ...(isScratchProject(project, scratchRoot) ? { isScratch: true as const } : {}),
      })),
      environmentId,
      query,
    }).map(({ id, label, path }) => ({ id, title: label, path }));
  });

  const restartAgentSession = Effect.fn("ComposerApi.restartAgentSession")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
    }) {
      const client = yield* rpc.client;
      const threadId = input.threadId;
      const projection = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
      });
      const commandId = yield* nextCommandId;
      yield* Effect.forEach(
        projection.providerSessions,
        (session) =>
          client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "provider-session.detach",
            commandId: CommandId.make(`${commandId}:detach:${session.id}`),
            threadId,
            providerSessionId: session.id,
            reason: "client-requested",
          }),
        { discard: true },
      );
      yield* client[WS_METHODS.serverRefreshProviders]({
        instanceId: input.instanceId,
        ...(input.cwd.length > 0 ? { cwd: input.cwd } : {}),
        fresh: true,
      });
    },
    Effect.mapError(
      (cause) => new ComposerRequestError({ operation: "restartAgentSession", cause }),
    ),
  );

  // A fork or side chat message whose reply was lost may exist; the next attempt, also after a
  // reload, resends the fork or checks whether the message landed.
  const unconfirmedForks = makeUnconfirmedSideChatForks(() => window.sessionStorage);

  const discardSideChat = (threadId: ThreadId) =>
    discardUnusedSideChat(threadId).pipe(Effect.provideService(T3Rpc.T3Rpc, rpc), Effect.ignore);

  const startSideChat: (
    sourceThreadId: ThreadId,
    runtimeMode: RuntimeModeValue | null,
    message: SendPromptInput | null,
    reuseUnconfirmed: boolean,
  ) => Effect.Effect<SideChatStart, ComposerError> = Effect.fn("ComposerApi.startSideChat")(
    function* (
      sourceThreadId: ThreadId,
      runtimeMode: RuntimeModeValue | null,
      message: SendPromptInput | null,
      reuseUnconfirmed: boolean,
    ) {
      const environmentId = yield* rpc.environmentId;
      const parent = scopeThreadRef(environmentId, sourceThreadId);
      const shellOf = (snapshot: OrchestrationV2ShellSnapshot, threadId: ThreadId) =>
        Option.fromUndefinedOr(snapshot.threads.find((thread) => thread.id === threadId)).pipe(
          Option.map((thread) => ({
            runtimeMode: thread.runtimeMode,
            archivedAt: thread.archivedAt,
            latestRun: thread.latestRunId,
            latestUserMessageAt: thread.latestUserMessageAt,
          })),
        );
      const turnKey = message === null ? undefined : sideChatTurnKeyOf(message, environmentId);
      let reused: UnconfirmedSideChatFork | null = null;
      if (reuseUnconfirmed) {
        const snapshot = Option.flatMap(
          yield* Stream.runHead(shells.changes(environmentId)),
          (state) => state.snapshot,
        );
        reused = unconfirmedForks.readReusable(
          parent,
          (targetThreadId) =>
            Option.getOrNull(Option.flatMap(snapshot, (value) => shellOf(value, targetThreadId))),
          turnKey,
        );
      }
      // apps/web's useSideChat: a message sent without an answer is never sent again, since its
      // run may already exist; recovery only reads whether it landed.
      if (reused?.messageId !== undefined) {
        const attempt = { sourceThreadId, commandId: reused.commandId, turnKey: turnKey ?? null };
        const confirmed = yield* Effect.exit(
          rpc.run(
            Operations.confirmSideChatTurn({
              threadId: reused.targetThreadId,
              messageId: reused.messageId,
            }),
          ),
        );
        if (Exit.isSuccess(confirmed) && confirmed.value) {
          unconfirmedForks.clear(parent, reused.commandId, turnKey);
          return { _tag: "Started" as const, threadId: reused.targetThreadId };
        }
        return {
          _tag: "Unconfirmed" as const,
          attempt,
          detail: Exit.isFailure(confirmed) ? failureDetail(Cause.squash(confirmed.cause)) : null,
        };
      }
      const fork = reused ?? {
        targetThreadId: yield* nextThreadId,
        commandId: yield* nextCommandId,
      };
      // Stored before sending, so a reload while the fork is in flight still resends it.
      unconfirmedForks.write(parent, fork);
      yield* rpc
        .run(
          Operations.forkSideChat({
            commandId: fork.commandId,
            sourceThreadId,
            targetThreadId: fork.targetThreadId,
            // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the server as the thread title, shared by every viewer
            title: "Side chat",
            creationSource: "web",
          }),
        )
        .pipe(
          Effect.onError((cause) =>
            Effect.sync(() => {
              if (!outcomeUnknown(cause)) unconfirmedForks.clear(parent, fork.commandId);
            }),
          ),
          Effect.mapError(
            (cause) => new ComposerRequestError({ operation: "forkSideChat", cause }),
          ),
        );
      const arrived = yield* shells.changes(environmentId).pipe(
        Stream.filterMap((state) => Result.fromOption(state.snapshot, () => undefined)),
        Stream.filterMap((snapshot) =>
          Result.fromOption(shellOf(snapshot, fork.targetThreadId), () => undefined),
        ),
        Stream.runHead,
        Effect.timeoutOption(SIDE_CHAT_ARRIVAL),
        Effect.map(Option.flatten),
      );
      if (Option.isNone(arrived)) {
        if (reused !== null) unconfirmedForks.clear(parent, fork.commandId);
        return yield* new ComposerRequestError({
          operation: "forkSideChat",
          cause: msg("The side chat was created, but it did not reach this client."),
        });
      }
      unconfirmedForks.clear(parent, fork.commandId);
      if (arrived.value.archivedAt !== null) {
        return yield* new ComposerRequestError({
          operation: "forkSideChat",
          cause: msg("The side chat is no longer available."),
        });
      }
      // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
      if (reused !== null && sideChatHasStarted(arrived.value)) {
        return yield* startSideChat(sourceThreadId, runtimeMode, message, false);
      }
      // apps/web's useSideChat: a start that fails after the fork drops the empty side chat, but
      // a recovered fork may belong to another client even if it still has no messages.
      const discard = reused === null ? discardSideChat(fork.targetThreadId) : Effect.void;
      if (runtimeMode !== null && runtimeMode !== arrived.value.runtimeMode) {
        yield* setRuntimeMode({ threadId: fork.targetThreadId, runtimeMode }).pipe(
          Effect.tapError(() => discard),
        );
      }
      if (message !== null) {
        const turn = { commandId: yield* nextCommandId, messageId: yield* nextMessageId };
        unconfirmedForks.write(parent, { targetThreadId: fork.targetThreadId, ...turn }, turnKey);
        let unanswered = false;
        yield* dispatchPrompt(
          { ...message, threadId: fork.targetThreadId },
          {
            ...turn,
            failed: (cause) =>
              Effect.sync(() => {
                unanswered = outcomeUnknown(cause);
              }),
          },
        ).pipe(
          Effect.tapError(() => {
            if (unanswered) return Effect.void;
            unconfirmedForks.clear(parent, turn.commandId, turnKey);
            return discard;
          }),
        );
        unconfirmedForks.clear(parent, turn.commandId, turnKey);
      }
      return { _tag: "Started" as const, threadId: fork.targetThreadId };
    },
  );
  const forkSideChat = (sourceThreadId: ThreadId, runtimeMode: RuntimeModeValue | null) =>
    startSideChat(sourceThreadId, runtimeMode, null, true).pipe(
      Effect.flatMap((started) =>
        started._tag === "Started"
          ? Effect.succeed(started.threadId)
          : Effect.die("a side chat without a message has no turn to confirm"),
      ),
    );
  const sendSideChat = (message: SendPromptInput, runtimeMode: RuntimeModeValue | null) =>
    startSideChat(message.threadId, runtimeMode, message, true);
  const forgetSideChatAttempt = (attempt: SideChatAttempt) =>
    Effect.map(rpc.environmentId, (environmentId) =>
      unconfirmedForks.clear(
        scopeThreadRef(environmentId, attempt.sourceThreadId),
        attempt.commandId,
        attempt.turnKey ?? undefined,
      ),
    );

  const captureRef = yield* Ref.make<VoiceCapture | null>(null);
  // One failed recording at a time, as apps/web's controller keeps for its Retry.
  const keptRef = yield* Ref.make<KeptRecording | null>(null);
  let keptCount = 0;
  // The audio callback publishes many times a second, so listeners take activity directly.
  let activityNow = IDLE_ACTIVITY;
  const interruptionListeners = new Set<(interruption: VoiceInterruption) => void>();
  const reportInterruption = (interruption: VoiceInterruption) => {
    for (const listener of interruptionListeners) listener(interruption);
  };
  const activityListeners = new Set<(activity: VoiceActivity) => void>();
  const publishActivity = (next: VoiceActivity) => {
    if (
      next.level === activityNow.level &&
      next.levels === activityNow.levels &&
      next.preview === activityNow.preview
    ) {
      return;
    }
    activityNow = next;
    for (const listener of activityListeners) listener(next);
  };
  const settleActivity = Effect.sync(() => publishActivity(IDLE_ACTIVITY));
  // The live transcript stays on screen while the recording is transcribed.
  const takeCapture = Effect.gen(function* () {
    const capture = yield* Ref.getAndSet(captureRef, null);
    if (!capture) return null;
    yield* stopCapture(capture);
    publishActivity({ ...activityNow, level: 0 });
    return capture;
  });
  const stopRecording = takeCapture.pipe(
    Effect.map((capture) => {
      capture?.abort.abort();
      return !capture || capture.chunks.length === 0 ? null : pcmBytes(capture.chunks);
    }),
    Effect.ensuring(settleActivity),
  );
  /** The device's grant names where audio goes, not the draft: null is this service's own. */
  const voiceRpc = (environmentId: EnvironmentId | null) =>
    environmentId === null ? rpc : environments.rpc(environmentId);
  /** The environment's own model, or the cloud provider through the environment the grant names. */
  const transcribe = (
    pcm: Uint8Array,
    options: SpeechTranscriptionOptions,
    transcriber: EnvironmentId | null,
    cloud: CloudVoiceTarget | null,
  ) =>
    transcribeWith(
      voiceRpc(cloud === null ? transcriber : cloud.environmentId).http,
      transcriptionRequest(pcm, options, cloud),
    );
  const keep = (
    pcm: Uint8Array,
    transcription: SpeechTranscriptionOptions,
    transcriber: EnvironmentId | null,
    cloud: CloudVoiceTarget | null,
  ) =>
    Effect.suspend(() => {
      keptCount += 1;
      const id = `voice-recording-${keptCount}`;
      return Ref.set(keptRef, { id, pcm, transcription, transcriber, cloud }).pipe(Effect.as(id));
    });
  const take = (recording: string) =>
    Ref.modify(keptRef, (kept): [KeptRecording | null, KeptRecording | null] =>
      kept?.id === recording ? [kept, null] : [null, kept],
    );
  /**
   * Transcribes in one request; a failure keeps the audio so Retry needs no new recording.
   * Audio for a cloud provider is dropped once this device no longer chooses that provider.
   */
  const transcribeKept = Effect.fn("ComposerApi.voice.transcribeKept")(
    function* (
      pcm: Uint8Array,
      transcription: SpeechTranscriptionOptions,
      transcriber: EnvironmentId | null,
      cloud: CloudVoiceTarget | null,
    ) {
      if (cloud !== null && !(yield* cloud.stillChosen)) {
        return yield* new VoiceCaptureError({ stage: "transcribe", cause: "destination-changed" });
      }
      return yield* transcribe(pcm, transcription, transcriber, cloud);
    },
    (effect, pcm, transcription, transcriber, cloud) =>
      effect.pipe(
        Effect.catchIf(
          (error) => error.cause !== "destination-changed",
          (error) =>
            keep(pcm, transcription, transcriber, cloud).pipe(
              Effect.flatMap((recording) =>
                Effect.fail(
                  new VoiceCaptureError({
                    stage: "transcribe",
                    cause: error.cause,
                    recording,
                    ...(error.reason === undefined ? {} : { reason: error.reason }),
                  }),
                ),
              ),
            ),
        ),
      ),
  );
  /** apps/web's requireCloudSpeechKey, on the environment that holds the provider's key. */
  const requireCloudKey = Effect.fn("ComposerApi.voice.requireCloudKey")(function* (
    target: CloudVoiceTarget,
  ) {
    const keys = yield* environments
      .rpc(target.environmentId)
      .http.execute(HttpClientRequest.get("/api/voice/cloud/keys"))
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(CloudSpeechKeys)),
        Effect.mapError((cause) => new VoiceCaptureError({ stage: "prepare", cause })),
      );
    if (keys[target.provider] === true) return;
    return yield* new VoiceCaptureError({
      stage: "prepare",
      cause: "missing-key",
      reason: new CloudSpeechError({ provider: target.provider, reason: "missing-key" }).message,
    });
  });
  const speechPost = <A, I>(
    path: string,
    body: unknown,
    schema: Schema.Codec<A, I>,
    stage: VoiceCaptureError["stage"],
    environmentId: EnvironmentId | null = null,
  ) =>
    voiceRpc(environmentId)
      .http.execute(HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            // apps/web shows the environment's own reason a model download failed.
            const response = cause._tag === "HttpClientError" ? cause.response : undefined;
            const body =
              stage !== "download" || response === undefined
                ? Option.none()
                : yield* Effect.option(response.json);
            const detail = Option.getOrUndefined(
              Option.flatMapNullishOr(body, (json) =>
                speechModelDownloadErrorDetail(Option.getOrNull(decodeInternalError(json))),
              ),
            );
            return yield* new VoiceCaptureError({
              stage,
              cause,
              ...(detail === undefined ? {} : { reason: detail }),
            });
          }),
        ),
      );
  const status = (environmentId: EnvironmentId | null) =>
    voiceRpc(environmentId)
      .http.execute(HttpClientRequest.get("/api/voice/status"))
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentSpeechStatus)),
        Effect.orElseSucceed(() => null),
      );
  const prewarm = Effect.fn("ComposerApi.voice.prewarm")(function* (environmentId: EnvironmentId) {
    const claim = speechPrewarm.claim(environmentId, yield* Clock.currentTimeMillis);
    if (claim === null) return;
    const speech = yield* status(environmentId);
    // An exclusive preparation would reject a recording started while the model loads.
    if (speech !== null && (!speech.supported || speech.supportsConcurrentPreparation !== true))
      return;
    if (
      speech === null ||
      speech.modelUnloadTimeout === "immediately" ||
      speech.state === "missing-model" ||
      !claim.current()
    )
      return claim.release();
    const prepared = yield* HttpClient.filterStatusOk(voiceRpc(environmentId).http)
      .execute(HttpClientRequest.post("/api/voice/models/prepare"))
      .pipe(Effect.timeout("2 minutes"), Effect.isSuccess);
    if (!prepared) claim.release();
  });
  const voice: ComposerApi["Service"]["voice"] = {
    status,
    prewarm,
    requireCloudKey,
    start: Effect.fn("ComposerApi.voice.start")(function* (microphones, options) {
      const capture = yield* Effect.sync((): VoiceCapture => ({
        recording: null,
        chunks: [],
        transcription: options?.transcription ?? DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        transcriber: options?.environmentId ?? null,
        cloud: options?.cloud ?? null,
        abort: new AbortController(),
        live: null,
      }));
      let level = 0;
      capture.recording = yield* microphone
        .record(
          microphones,
          (heard, sampleRate) => {
            // A resampler can overshoot ±1, which the server rejects (apps/web).
            const chunk = heard.map((sample) => Math.max(-1, Math.min(1, sample)));
            capture.chunks.push(chunk);
            capture.live?.feed(chunk);
            level = nextLevel(level, chunk, sampleRate);
            publishActivity({
              ...activityNow,
              level: Math.round(level * 50) / 50,
              levels: activityNow.levels + 1,
            });
          },
          reportInterruption,
        )
        .pipe(
          Effect.mapError(
            (error) => new VoiceCaptureError({ stage: error.stage, cause: error.cause }),
          ),
        );
      yield* Ref.set(keptRef, null);
      const previous = yield* Ref.getAndSet(captureRef, capture);
      if (previous) {
        previous.abort.abort();
        yield* stopCapture(previous);
      }
      publishActivity(IDLE_ACTIVITY);
      if (options?.live !== true) return;
      // Without the stream the recording still transcribes in one request when it ends.
      const access = yield* voiceRpc(capture.transcriber)
        .mediaAccess(SPEECH_STREAM_PATH)
        .pipe(Effect.option);
      if (Option.isNone(access) || capture.abort.signal.aborted) return;
      // apps/web: PCM16 halves the upload where the environment takes it.
      const speech = yield* status(capture.transcriber);
      const pcm16 = speech?.supported === true && speech.supportsStreamPcm16 === true;
      if (capture.abort.signal.aborted || (yield* Ref.get(captureRef)) !== capture) return;
      const live = yield* Effect.option(
        Effect.try({
          try: () =>
            openSpeechStream({
              url: withDeviceHubQuery(access.value.wsBase, access.value),
              options: capture.transcription,
              audioEncoding: pcm16 ? "pcm16" : "float32",
              // No editor here shows a live transcript, so the stream skips partial text.
              partialText: false,
              signal: capture.abort.signal,
              canSend: () => true,
              onText: (preview) => publishActivity({ ...activityNow, preview }),
              onError: () => undefined,
            }),
          catch: (cause) => new VoiceCaptureError({ stage: "transcribe", cause }),
        }),
      );
      if (Option.isNone(live)) return;
      for (const chunk of capture.chunks) live.value.feed(chunk);
      capture.live = live.value;
    }),
    activity: Stream.callback<VoiceActivity>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (activity: VoiceActivity) => Queue.offerUnsafe(queue, activity);
          activityListeners.add(listener);
          listener(activityNow);
          return listener;
        }),
        (listener) => Effect.sync(() => activityListeners.delete(listener)),
      ),
    ),
    interruptions: Stream.callback<VoiceInterruption>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (interruption: VoiceInterruption) =>
            Queue.offerUnsafe(queue, interruption);
          interruptionListeners.add(listener);
          return listener;
        }),
        (listener) => Effect.sync(() => interruptionListeners.delete(listener)),
      ),
    ),
    recording: Ref.get(captureRef).pipe(Effect.map((capture) => capture !== null)),
    stopRecording,
    stop: Effect.gen(function* () {
      const capture = yield* takeCapture;
      if (!capture) return "";
      const live = capture.live;
      if (live !== null) {
        const text = yield* Effect.option(
          Effect.tryPromise({
            try: (signal) => {
              signal.addEventListener("abort", () => capture.abort.abort(), { once: true });
              return live.finish();
            },
            catch: (cause) => new VoiceCaptureError({ stage: "transcribe", cause }),
          }),
        );
        if (Option.isSome(text)) return text.value.trim();
      }
      // A live stream that failed leaves the recording to transcribe in one request.
      capture.abort.abort();
      return capture.chunks.length === 0
        ? ""
        : yield* transcribeKept(
            pcmBytes(capture.chunks),
            capture.transcription,
            capture.transcriber,
            capture.cloud,
          );
    }).pipe(Effect.ensuring(settleActivity)),
    retry: Effect.fn("ComposerApi.voice.retry")(function* (recording) {
      const kept = yield* take(recording);
      if (kept === null) {
        return yield* new VoiceCaptureError({ stage: "transcribe", cause: "recording-dropped" });
      }
      return yield* transcribeKept(kept.pcm, kept.transcription, kept.transcriber, kept.cloud);
    }),
    keepRecording: (pcm) => keep(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, null, null),
    takeRecording: (recording) => take(recording).pipe(Effect.map((kept) => kept?.pcm ?? null)),
    cancel: Ref.set(keptRef, null).pipe(
      Effect.andThen(Ref.getAndSet(captureRef, null)),
      Effect.flatMap((capture) => {
        capture?.abort.abort();
        return capture ? stopCapture(capture) : Effect.void;
      }),
      Effect.ensuring(settleActivity),
    ),
    cleanUp: (request) =>
      speechPost(
        "/api/voice/post-process",
        request,
        EnvironmentSpeechPostProcessingResult,
        "cleanup",
      ).pipe(Effect.map((result) => result.text)),
    models: (environmentId, benchmarks) =>
      voiceRpc(environmentId)
        .http.execute(
          HttpClientRequest.get(
            benchmarks ? "/api/voice/models?benchmarks=1" : "/api/voice/models",
          ),
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentSpeechModels)),
          Effect.mapError((cause) => new VoiceCaptureError({ stage: "models", cause })),
        ),
    downloadModel: (environmentId, modelId) =>
      speechPost(
        "/api/voice/models/download",
        { modelId },
        EnvironmentSpeechModelDownload,
        "download",
        environmentId,
      ),
    selectModel: (environmentId, modelId) =>
      Effect.sync(() => speechPrewarm.forget(environmentId)).pipe(
        Effect.andThen(
          speechPost(
            "/api/voice/models/select",
            { modelId },
            Schema.Unknown,
            "download",
            environmentId,
          ),
        ),
        Effect.asVoid,
      ),
    cancelModelDownload: (environmentId, modelId) =>
      speechPost(
        "/api/voice/models/cancel",
        { modelId },
        Schema.Unknown,
        "download",
        environmentId,
      ).pipe(Effect.asVoid),
  };

  const refreshWorkspace = Effect.fn("ComposerApi.refreshWorkspace")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string;
    readonly fresh?: boolean;
  }) {
    const client = yield* rpc.client;
    const environmentId = yield* rpc.environmentId;
    const startedProvider = Option.getOrNull(
      yield* Stream.runHead(servers.config(environmentId)),
    )?.providers.find((provider) => provider.instanceId === input.instanceId);
    const result = yield* client[WS_METHODS.serverRefreshProviders]({
      instanceId: input.instanceId,
      cwd: input.cwd,
      ...(input.fresh === true ? { fresh: true } : {}),
      workspaceSnapshotsOnDemand: true,
      ...(servers.subscription.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
      ...(servers.subscription.providerCatalogsOnDemand === true
        ? { providerCatalogsOnDemand: true }
        : {}),
      // The held slash commands and skills are stale or missing, so the reply brings the current.
      ...(startedProvider?.catalogDigest !== undefined &&
      startedProvider.loadedCatalogDigest !== startedProvider.catalogDigest
        ? { machineCatalog: true }
        : {}),
    });
    yield* servers.recordProviderRefresh(environmentId, {
      instanceId: input.instanceId,
      cwd: input.cwd,
      fresh: input.fresh === true,
      providers: result.providers,
      startedProvider,
    });
  });

  const limitRecovery = (threadId: ThreadId) =>
    Stream.unwrap(Effect.map(rpc.environmentId, shells.changes)).pipe(
      Stream.filterMap((state) => Result.fromOption(state.snapshot, () => undefined)),
      Stream.mapEffect((snapshot) =>
        Effect.map(Clock.currentTimeMillis, (nowMs) => {
          const thread = snapshot.threads.find((candidate) => candidate.id === threadId);
          return thread === undefined ? null : limitRecoveryNoticeOf(thread, nowMs);
        }),
      ),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    );

  const providerThreadStarted = Effect.fn("ComposerApi.providerThreadStarted")(function* (
    threadId: ThreadId,
  ) {
    const environmentId = yield* rpc.environmentId;
    const snapshot = Option.flatMap(
      yield* Stream.runHead(shells.changes(environmentId)),
      (state) => state.snapshot,
    );
    if (Option.isNone(snapshot)) return false;
    const thread = snapshot.value.threads.find((candidate) => candidate.id === threadId);
    return (thread?.activeProviderThreadId ?? null) !== null;
  });

  const uploadFeedback = Effect.fn("ComposerApi.uploadFeedback")(
    function* (input: { readonly threadId: ThreadId; readonly reason?: string }) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.providerUploadFeedback]({
        threadId: input.threadId,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      return result.feedbackId;
    },
    Effect.mapError((cause) => new ComposerRequestError({ operation: "uploadFeedback", cause })),
  );

  // The grants are read once the environment's session is up: before that it is not registered.
  const canManageProviders = rpc.client.pipe(
    Effect.andThen(rpc.environmentId),
    Effect.flatMap(environments.sessionGrants),
    Effect.map((grants) => grants.scopes.includes(AuthProvidersManageScope)),
    Effect.orElseSucceed(() => false),
    Effect.withSpan("ComposerApi.canManageProviders"),
  );

  const consumeResetCredit = Effect.fn("ComposerApi.consumeResetCredit")(
    function* (input: ProviderConsumeResetCreditInput) {
      const client = yield* rpc.client;
      return yield* client[WS_METHODS.providerConsumeResetCredit](input);
    },
    Effect.mapError(
      (cause) => new ComposerRequestError({ operation: "consumeResetCredit", cause }),
    ),
  );

  const updateLimitRecovery = Effect.fn("ComposerApi.updateLimitRecovery")(function* (input: {
    readonly threadId: ThreadId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
  }) {
    yield* rpc
      .run(
        Operations.updateThreadMetadata({
          threadId: input.threadId,
          limitRecovery: input.limitRecovery,
        }),
      )
      .pipe(
        Effect.mapError((cause) => new ComposerRequestError({ operation: "limitRecovery", cause })),
      );
  });

  const providerStatus = (instanceId: ProviderInstanceId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const environmentId = yield* rpc.environmentId;
        // Welcome refuses Set up without this, so the banner offers it only with it.
        const canManage = yield* canManageProviders;
        const entries = Option.getOrElse(
          yield* Stream.runHead(environments.entries),
          (): ReadonlyArray<Environments.EnvironmentEntry> => [],
        );
        const entry = entries.find((candidate) => candidate.environmentId === environmentId);
        const computer =
          entry === undefined ? null : Environments.environmentDisplayLabel(entry, entries);
        return servers.config(environmentId).pipe(
          Stream.map((config) => {
            const status = config?.providers.find((p) => p.instanceId === instanceId);
            if (config === null || status === undefined) return null;
            const allowed = config.providers.filter((provider) =>
              isManagedDriverAllowed(config.managedPolicy, provider.driver),
            );
            return providerStatusNoticeOf(environmentId, status, {
              canManage,
              guided: welcomeGuidesInstance(allowed, instanceId),
              computer,
            });
          }),
        );
      }),
    ).pipe(Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)));

  const codexCliNotice = (instanceId: ProviderInstanceId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const environmentId = yield* rpc.environmentId;
        if (!(yield* canManageProviders)) return Stream.make(null);
        return servers.config(environmentId).pipe(
          Stream.map((config) => {
            const provider = config?.providers.find((p) => p.instanceId === instanceId);
            return showsCodexCliNotice({ environmentId, provider, config, dismissals: {}, now: 0 })
              ? { environmentId, instanceId }
              : null;
          }),
        );
      }),
    ).pipe(Stream.changesWith((a, b) => a?.instanceId === b?.instanceId));

  const refreshProviderStatus = (instanceId: ProviderInstanceId) =>
    rpc.client.pipe(
      Effect.flatMap((client) =>
        client[WS_METHODS.serverRefreshProviders]({
          instanceId,
          refreshModels: true,
          omitProviders: true,
        }),
      ),
      Effect.ignore,
    );

  const projectClone = (projectId: ProjectId) =>
    rpc
      .follow((client) => client[WS_METHODS.subscribeProjectClones]({}))
      .pipe(
        Stream.map((clones) => clones.find((clone) => clone.projectId === projectId) ?? null),
        Stream.map((clone) => (clone === null || clone.phase === "done" ? null : clone)),
        Stream.changesWith((a, b) => a?.sequence === b?.sequence && a?.phase === b?.phase),
        Stream.catch(() => Stream.succeed(null)),
      );

  const projectCloneAction = Effect.fn("ComposerApi.projectCloneAction")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly action: "cancel" | "retry" | "remove";
    }) {
      const client = yield* rpc.client;
      const payload = { projectId: input.projectId };
      if (input.action === "remove") {
        // Unforced, so a thread created since the failed clone is never deleted with it.
        yield* client[WS_METHODS.projectsMutate]({
          type: "project.delete",
          commandId: yield* nextCommandId,
          projectId: input.projectId,
        });
        return;
      }
      yield* input.action === "cancel"
        ? client[WS_METHODS.projectCloneCancel](payload)
        : client[WS_METHODS.projectCloneRetry](payload);
    },
    Effect.mapError((cause) => new ComposerRequestError({ operation: "projectClone", cause })),
  );

  return {
    catalog,
    providerThreadStarted,
    uploadFeedback,
    canManageProviders,
    consumeResetCredit,
    limitRecovery,
    updateLimitRecovery,
    providerStatus,
    codexCliNotice,
    refreshProviderStatus,
    projectClone,
    projectCloneAction,
    // A failed scan leaves the machine-wide lists, as apps/web does.
    refreshWorkspace: (input) => refreshWorkspace(input).pipe(Effect.ignore),
    searchThreads,
    searchProjects,
    promptSuggestion: (threadId) =>
      Stream.unwrap(
        rpc.client.pipe(
          Effect.map((client) =>
            client[ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion]({
              threadId: threadId,
            }).pipe(
              Stream.map((suggestion) => suggestion?.text ?? null),
              Stream.mapError(
                (cause) => new ComposerRequestError({ operation: "promptSuggestion", cause }),
              ),
            ),
          ),
        ),
      ),
    forkSideChat,
    sendSideChat,
    forgetSideChatAttempt,
    discardSideChat,
    restartAgentSession,
    notices,
    retryConnection: (environmentId) => environments.retry(environmentId),
    disconnect: (environmentId) => environments.setEnabled(environmentId, false),
    voice,
    loadDraft: (key) => Effect.sync(() => Option.fromNullishOr(readStoredDraft(key))),
    saveDraft,
    // apps/web's moveComposerContent: every part of the draft goes, unless `to` holds its own.
    moveDraft: Effect.fn("ComposerApi.moveDraft")(function* (from: string, to: string) {
      const registry = Option.getOrNull(yield* Effect.serviceOption(AtomRegistry.AtomRegistry));
      const holds = (key: string) => holdsDraft(registry, key);
      if (from === to || !holds(from) || holds(to)) return;
      const draft = readStoredDraft(from);
      if (!moveDraftEntry(from, to)) return;
      draftBaselines.set(to, hasDraftContent(draft) ? draft : null);
      draftBaselines.set(from, null);
      if (registry !== null) {
        moveReviewComments(registry, from, to);
        movePendingKeys(registry, from, to);
      }
    }),
    holdsUnsentWork: Effect.fn("ComposerApi.holdsUnsentWork")(function* (key: string) {
      const registry = Option.getOrNull(yield* Effect.serviceOption(AtomRegistry.AtomRegistry));
      return holdsDraft(registry, key) || (sending.get(key) ?? 0) > 0;
    }),
    keepSending: Effect.fn("ComposerApi.keepSending")(function* <A, E>(
      key: string,
      send: Effect.Effect<A, E>,
    ) {
      sending.set(key, (sending.get(key) ?? 0) + 1);
      const done = Effect.sync(() => {
        const left = (sending.get(key) ?? 1) - 1;
        if (left === 0) sending.delete(key);
        else sending.set(key, left);
      });
      const fiber = yield* send.pipe(Effect.ensuring(done), Effect.forkIn(scope));
      return yield* Fiber.join(fiber);
    }),
    persistDraft,
    holdUnsavedEdits: (key, draft) =>
      Effect.sync(() => {
        let built: StoredDraft | undefined;
        unsavedDrafts.set(key, () => (built ??= draft()));
      }),
    dropUnsavedEdits: (key) => Effect.sync(() => void unsavedDrafts.delete(key)),
    saveUnsavedEditsOnClose: (key) =>
      Stream.callback<never>(() =>
        Effect.addFinalizer(() =>
          Effect.suspend(() => {
            const draft = unsavedDrafts.get(key);
            return draft === undefined ? Effect.void : Effect.ignore(persistDraft(key, draft()));
          }),
        ),
      ),
    listStash: readStash,
    stash,
    saveStash: Effect.fn("ComposerApi.saveStash")(function* (input) {
      // apps/web's stash names each mentioned thread's machine; a mention here leaves out its own.
      const environmentId = yield* rpc.environmentId;
      const context =
        input.context === undefined
          ? undefined
          : {
              ...input.context,
              threadMentions: input.context.threadMentions.map((mention) =>
                mention.environmentId === undefined ? { ...mention, environmentId } : mention,
              ),
            };
      const entry = yield* makeStashEntry({ ...input, context });
      const current = yield* readStash;
      return yield* writeStash([entry, ...current].slice(0, MAX_STASH_ENTRIES));
    }),
    removeStash: (id) =>
      readStash.pipe(Effect.flatMap((current) => writeStash(current.filter((e) => e.id !== id)))),
    sendPrompt,
    sendWhenUploaded,
    launchThread,
    listDraftRefs,
    listDraftRefPage,
    previousWorktree,
    tracksFolders,
    ensureScratchProject,
  } satisfies ComposerApi["Service"];
});

export const layer = Layer.effect(ComposerApi, make);
