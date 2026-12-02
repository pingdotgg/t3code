import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  EnvironmentId,
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  type ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
  WS_METHODS,
  EnvironmentSpeechModelDownload,
  EnvironmentSpeechModels,
  type EnvironmentSpeechPostProcessingRequest,
  EnvironmentSpeechPostProcessingResult,
  EnvironmentSpeechStatus,
  EnvironmentSpeechTranscriptionResult,
  SPEECH_STREAM_PATH,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
  type OrchestrationV2ShellSnapshot,
  type ServerConfig,
  type ServerProvider,
  type VoiceMicrophoneEntry,
  type OrchestrationV2LimitRecoveryUpdate,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
import type { M } from "gt-i18n";
import { asText, withDetail } from "../i18n/messages.ts";
import {
  presentConnectionDiagnosis,
  presentConnectionState,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import {
  type ComposerThreadCandidate,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@t3tools/client-runtime/composerThreadItems";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { ThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import { withDeviceHubQuery } from "@t3tools/client-runtime/device/hub-access";
import { openSpeechStream } from "@t3tools/client-runtime/voice-input";
import { isLostTransportCause } from "@t3tools/client-runtime/rpc";
import * as Operations from "@t3tools/client-runtime/operations";
import * as Clock from "effect/Clock";
import { msg } from "gt-i18n";
import { nextCommandId, nextId, nextMessageId, nextThreadId } from "../lib/clientIds.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  StashEntry,
  StoredDraft,
  ComposerCatalog,
  type CitedContextRecord,
  type ComposerEnvironmentNotices,
  type ComposerCatalogProvider,
  type LaunchThreadInput,
  type LimitRecoveryNotice,
  type ProjectCloneNotice,
  type ProviderStatusNotice,
  type ModelOptionSelection,
  ThreadMention,
  type ProjectMention,
  type RuntimeModeValue,
  type SendPromptInput,
} from "../components/composer/composerSchemas.ts";
import { attachmentContextRecords } from "../components/composer/composerLogic.ts";
import { preferredMicrophoneId } from "../components/composer/microphones.ts";
import { storedJson, type StoredValue } from "../lib/storage.ts";
import type { UploadedAttachment } from "../model.ts";
import * as Environments from "./Environments.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as T3Server from "./T3Server.ts";

const COMPOSER_FAILURES = {
  compact: "Compaction failed",
  limitRecovery: "Could not change auto-resume",
  projectClone: "Project clone action failed",
  sendPrompt: "Send message failed",
  launchThread: "Start thread failed",
  setRuntimeMode: "Change permissions failed",
  restartAgentSession: "Restart agent session failed",
  forkSideChat: "Side chat failed",
  promptSuggestion: "Prompt suggestion failed",
  ensureScratch: "Could not start without a project",
} as const;

class ComposerRequestError extends Schema.TaggedError<ComposerRequestError>()(
  "ComposerRequestError",
  {
    operation: Schema.Literals([
      "compact",
      "sendPrompt",
      "launchThread",
      "setRuntimeMode",
      "restartAgentSession",
      "forkSideChat",
      "promptSuggestion",
      "ensureScratch",
      "limitRecovery",
      "projectClone",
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
    stage: Schema.Literals(["microphone", "record", "transcribe", "cleanup", "models", "download"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    switch (this.stage) {
      case "microphone":
        return msg("Microphone access is required for voice input.");
      case "record":
        return msg("Could not start voice recording.");
      case "transcribe":
        return msg("Could not transcribe this recording.");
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
  readonly preview: SpeechStreamText | null;
}

const IDLE_ACTIVITY: VoiceActivity = { level: 0, preview: null };

type ComposerError = ComposerRequestError | Environments.ClientError;

/** A failure's title, resolved now in the language on screen, then the error it wrapped. */
/** What the composer shows for a failure: the operation, then the error it wrapped. */
export const composerErrorText = (error: { readonly _tag: string; readonly message: string }) => {
  if (!isComposerRequestError(error)) return error.message;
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
  }
};

export class ComposerApi extends Context.Service<
  ComposerApi,
  {
    /** Provider catalog: models with option descriptors, skills, slash commands and runtime modes. */
    readonly catalog: Stream.Stream<ComposerCatalog>;
    readonly loadDraft: (key: string) => Effect.Effect<Option.Option<StoredDraft>>;
    readonly saveDraft: (key: string, draft: StoredDraft) => Effect.Effect<void>;
    readonly listStash: Effect.Effect<ReadonlyArray<StashEntry>>;
    readonly saveStash: (input: {
      readonly text: string;
      readonly attachments: ReadonlyArray<UploadedAttachment>;
    }) => Effect.Effect<ReadonlyArray<StashEntry>>;
    readonly removeStash: (id: string) => Effect.Effect<ReadonlyArray<StashEntry>>;
    /** `message.dispatch` with options, queue or steer delivery, and fresh sessions. */
    readonly sendPrompt: (input: SendPromptInput) => Effect.Effect<void, ComposerError>;
    /**
     * `orchestration.launchThread`: creates the thread and its first run in one commit. The id is
     * client-minted (`threadId`, or a fresh one), as apps/web mints it, so the UI can open it first.
     */
    readonly launchThread: (
      input: LaunchThreadInput,
      threadId?: ThreadId,
    ) => Effect.Effect<ThreadId, ComposerError>;
    /** A new-thread draft's branches, each with the worktree it is checked out in. */
    readonly listDraftRefs: (cwd: string) => Effect.Effect<ReadonlyArray<DraftRef>>;
    /** apps/web's resolvePreviousWorktreeSeed: the project's most recently updated worktree. */
    readonly previousWorktree: (projectId: ProjectId) => Stream.Stream<PreviousWorktree | null>;
    /** Finds or creates the environment's scratch project, as apps/web's openScratch. */
    readonly ensureScratchProject: Effect.Effect<ProjectId, ComposerError>;
    /**
     * Loads the provider's skills and commands for `cwd` (apps/web's workspace snapshot refresh);
     * the catalog then carries them.
     */
    readonly refreshWorkspace: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
    }) => Effect.Effect<void>;
    readonly setRuntimeMode: (input: {
      readonly threadId: ThreadId;
      readonly runtimeMode: RuntimeModeValue;
    }) => Effect.Effect<void, ComposerError>;
    /** Threads to mention with `@`, ranked like the command palette; an empty query matches none. */
    readonly searchThreads: (
      query: string,
      excludeThreadId?: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadMention>, ComposerError>;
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
    /** The project's clone or file copy still in progress or failed, as useProjectClone reads it. */
    readonly projectClone: (projectId: ProjectId) => Stream.Stream<ProjectCloneNotice | null>;
    readonly projectCloneAction: (input: {
      readonly projectId: ProjectId;
      readonly action: "cancel" | "retry";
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
      readonly available: Effect.Effect<boolean>;
      /** The environment's transcriber, or null when it cannot be read. */
      readonly status: Effect.Effect<EnvironmentSpeechStatus | null>;
      /**
       * Records from the first connected microphone in the user's saved order. `live` also
       * streams the audio to the environment, whose partial transcript `activity` reports.
       */
      readonly start: (
        microphones: ReadonlyArray<VoiceMicrophoneEntry>,
        options?: {
          readonly transcription: SpeechTranscriptionOptions;
          readonly live: boolean;
        },
      ) => Effect.Effect<void, VoiceCaptureError>;
      /** The running recording's level and live transcript; idle values between recordings. */
      readonly activity: Stream.Stream<VoiceActivity>;
      readonly stop: Effect.Effect<string, VoiceCaptureError>;
      /** Ends the recording without transcribing, for on-device dictation; null when nothing was heard. */
      readonly stopRecording: Effect.Effect<Uint8Array | null>;
      readonly cancel: Effect.Effect<void>;
      /** apps/web's transcript cleanup on the environment, a separate opt-in. */
      readonly cleanUp: (
        request: EnvironmentSpeechPostProcessingRequest,
      ) => Effect.Effect<string, VoiceCaptureError>;
      /** The environment's model catalog, with benchmarks for first-run setup's pick. */
      readonly models: (
        benchmarks: boolean,
      ) => Effect.Effect<EnvironmentSpeechModels, VoiceCaptureError>;
      readonly downloadModel: (
        modelId: string,
      ) => Effect.Effect<EnvironmentSpeechModelDownload, VoiceCaptureError>;
      readonly selectModel: (modelId: string) => Effect.Effect<void, VoiceCaptureError>;
      readonly cancelModelDownload: (modelId: string) => Effect.Effect<void, VoiceCaptureError>;
    };
  }
>()("@t3tools/web-effect/services/ComposerApi") {}

export const DraftRef = Schema.Struct({
  name: Schema.String,
  current: Schema.Boolean,
  isRemote: Schema.Boolean,
  worktreePath: Schema.NullOr(Schema.String),
});
export type DraftRef = typeof DraftRef.Type;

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

const MAX_STASH_ENTRIES = 100;
const KNOWN_RUNTIME_MODES = new Set<string>(RuntimeMode.literals);

const stashStore = storedJson("t3code.effect.prompt-stash.v1", Schema.Array(StashEntry));
// One store per draft key, so a keystroke reuses its compiled codec.
const draftStores = new Map<string, StoredValue<StoredDraft>>();
const draftStore = (key: string) => {
  let store = draftStores.get(key);
  if (store === undefined) {
    store = storedJson(`t3code.effect.draft.${key}`, StoredDraft);
    draftStores.set(key, store);
  }
  return store;
};

const isRuntimeMode = (mode: string): mode is RuntimeModeValue => KNOWN_RUNTIME_MODES.has(mode);

// Typing saves the draft on every key; storage sees one write per pause instead. Module-wide,
// so every environment's ComposerApi and the sidebar read what is still waiting.
const DRAFT_WRITE_DELAY = "300 millis";
const pendingDrafts = new Map<string, StoredDraft>();
let draftFlushQueued = false;

const flushDraftsNow = () => {
  for (const [key, draft] of pendingDrafts) {
    if (draft.text.length === 0 && draft.attachments.length === 0) {
      Effect.runSync(draftStore(key).remove);
    } else {
      draftStore(key).write(draft);
    }
  }
  pendingDrafts.clear();
};

const flushWhenHidden = () => {
  if (document.visibilityState === "hidden") flushDraftsNow();
};

/**
 * Writes the prompt's text straight to storage, keeping the draft's attachments, for a page that
 * is going away before the last key's message ran.
 */
export const writeDraftTextNow = (key: string, text: string) => {
  const previous = pendingDrafts.get(key) ?? Option.getOrUndefined(draftStore(key).read());
  if (previous?.text === text) return;
  pendingDrafts.set(key, { text, attachments: previous?.attachments ?? [] });
  flushDraftsNow();
};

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

/** ChatView's limitRecoveryRun: the latest run failed on a usage limit. */
const limitRecoveryNoticeOf = (thread: ShellThread): LimitRecoveryNotice | null =>
  thread.status !== "failed" ||
  thread.lastErrorClass !== "usage_limit" ||
  thread.latestRunId === null
    ? null
    : {
        runId: thread.latestRunId,
        errorCode: thread.lastErrorCode ?? null,
        resetAt: thread.usageLimitResetAt ?? null,
        stoppedAt: DateTime.formatIso(thread.latestRunCompletedAt ?? thread.updatedAt),
        settled: thread.settledOverride === "settled",
        requestPending: thread.pendingRuntimeRequest !== null,
        snoozedUntil: thread.snoozedUntil ? DateTime.formatIso(thread.snoozedUntil) : null,
        recovery: thread.limitRecovery ?? null,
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
  };
};

const NO_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

const NO_NOTICES: ComposerEnvironmentNotices = { connection: null, serverUpdate: null };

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

function catalogProviderFromServer(provider: ServerProvider): ComposerCatalogProvider {
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName ?? provider.driver,
    supportedRuntimeModes: (provider.supportedRuntimeModes ?? []).filter(isRuntimeMode),
    showInteractionModeToggle: provider.showInteractionModeToggle !== false,
    models: provider.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      ...(model.shortName ? { shortName: model.shortName } : {}),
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

const catalogFromConfig = (config: ServerConfig): ComposerCatalog => ({
  providers: config.providers.filter((p) => p.enabled).map(catalogProviderFromServer),
  freshContextSupported: config.environment.capabilities.freshContext === true,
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
) {
  if (mentions.length === 0 && attachments.length === 0 && annotations.length === 0) return {};
  const linked = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  const records = [
    ...mentions
      .map((mention) =>
        threadContextRecord({ environmentId, threadId: mention.threadId }, mention.title),
      )
      .filter((record) => linked.has(record.contextId)),
    ...attachmentContextRecords(text, attachments),
    ...annotations.filter((record) => linked.has(record.contextId)),
  ];
  return records.length > 0 ? { context: { version: 1 as const, records } } : {};
}

interface VoiceCapture {
  readonly stream: MediaStream;
  readonly context: AudioContext;
  readonly processor: ScriptProcessorNode;
  readonly chunks: Array<Float32Array>;
  readonly transcription: SpeechTranscriptionOptions;
  /** Aborts the live stream when the recording is dropped rather than finished. */
  readonly abort: AbortController;
  live: ReturnType<typeof openSpeechStream> | null;
}

const stopCapture = (capture: VoiceCapture) =>
  Effect.sync(() => {
    capture.processor.disconnect();
    for (const track of capture.stream.getTracks()) track.stop();
    capture.context.close().catch(() => undefined);
  });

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

const toChatAttachments = (attachments: ReadonlyArray<UploadedAttachment>) =>
  attachments.map((att) => ({
    type: att.type,
    id: att.id,
    name: att.name,
    mimeType: att.mimeType,
    sizeBytes: att.sizeBytes,
  }));

const toModelSelection = (
  provider: string,
  model: string,
  options: ReadonlyArray<ModelOptionSelection>,
) => ({
  instanceId: ProviderInstanceId.make(provider),
  model,
  ...(options.length > 0 ? { options: [...options] } : {}),
});

const makeStashEntry = Effect.fn("ComposerApi.makeStashEntry")(function* (input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<UploadedAttachment>;
}) {
  const id = yield* nextId("stash");
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  return { id, createdAt, text: input.text, attachments: [...input.attachments] };
});

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const environments = yield* Environments.Environments;
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  const threadOpens = yield* ThreadOpens;
  const scope = yield* Effect.scope;

  // A closing tab keeps the last keys typed; the finalizer covers a closing environment.
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      if (typeof window === "undefined") return;
      window.addEventListener("pagehide", flushDraftsNow);
      document.addEventListener("visibilitychange", flushWhenHidden);
    }),
    () =>
      Effect.sync(() => {
        if (typeof window !== "undefined") {
          window.removeEventListener("pagehide", flushDraftsNow);
          document.removeEventListener("visibilitychange", flushWhenHidden);
        }
        flushDraftsNow();
      }),
  );
  const saveDraft = (key: string, draft: StoredDraft) =>
    Effect.suspend(() => {
      pendingDrafts.set(key, draft);
      if (draftFlushQueued) return Effect.void;
      draftFlushQueued = true;
      return Effect.sleep(DRAFT_WRITE_DELAY).pipe(
        Effect.andThen(Effect.sync(flushDraftsNow)),
        Effect.ensuring(Effect.sync(() => (draftFlushQueued = false))),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

  const notices = (environmentId: EnvironmentId) => {
    const entry = environments.entries.pipe(
      Stream.map((list) => list.find((item) => item.environmentId === environmentId) ?? null),
    );
    // client-runtime's server update state is written only by the client that runs the update.
    // This app has no server update flow yet, so no update is ever in progress here.
    const serverUpdate = Stream.succeed<ComposerEnvironmentNotices["serverUpdate"]>(null);
    const connection = entry.pipe(
      Stream.changesWith((a, b) => a?.environmentId === b?.environmentId && a?.label === b?.label),
      Stream.switchMap((item) =>
        item === null
          ? Stream.succeed(null)
          : environments
              .connectionState(item.environmentId)
              .pipe(Stream.map((state) => connectionNotice(item, state))),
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
    Stream.map(catalogFromConfig),
  );

  const readStash = Effect.sync((): ReadonlyArray<StashEntry> => stashStore.readOr([]));
  const writeStash = (entries: ReadonlyArray<StashEntry>) =>
    stashStore.set(entries).pipe(Effect.as(entries));

  const sendPrompt = Effect.fn("ComposerApi.sendPrompt")(function* (input: SendPromptInput) {
    const client = yield* rpc.client;
    const modelSelection = toModelSelection(input.provider, input.model, input.modelOptions);
    if (input.compactFirst) {
      yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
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
        dispatchMode: { type: "start_immediately" },
      }).pipe(
        Effect.mapError((cause) => new ComposerRequestError({ operation: "compact", cause })),
      );
    }
    const commandId = yield* nextCommandId;
    const messageId = yield* nextMessageId;
    const environmentId = yield* rpc.environmentId;
    yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
      ...messageContext(
        input.text,
        environmentId,
        input.threadMentions,
        input.attachments,
        input.annotations,
      ),
      type: "message.dispatch",
      commandId,
      threadId: input.threadId,
      messageId,
      createdBy: "user",
      creationSource: "web",
      text: input.text,
      attachments: toChatAttachments(input.attachments),
      modelSelection,
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(input.dispatchMode === "steer" ? { deliveryIntent: "steer" as const } : {}),
      // After a compaction the message waits for it instead of steering it.
      dispatchMode:
        input.dispatchMode === "queue" || input.compactFirst
          ? { type: "queue_after_active" }
          : { type: "start_immediately" },
    }).pipe(
      Effect.mapError((cause) => new ComposerRequestError({ operation: "sendPrompt", cause })),
    );
  });

  const launchThread = Effect.fn("ComposerApi.launchThread")(function* (
    input: LaunchThreadInput,
    mintedThreadId?: ThreadId,
  ) {
    const client = yield* rpc.client;
    const commandId = yield* nextCommandId;
    const threadId = mintedThreadId ?? (yield* nextThreadId);
    const title = input.text.trim().split("\n")[0]?.slice(0, 80).trim() || "New thread";
    const environmentId = yield* rpc.environmentId;
    const result = yield* client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
      commandId,
      creationSource: "web",
      threadId,
      projectId: input.projectId,
      title,
      generateTitle: input.text.trim().length > 0,
      modelSelection: toModelSelection(input.provider, input.model, input.modelOptions),
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      workspaceStrategy: input.workspace,
      ...(input.text.trim().length > 0 || input.attachments.length > 0
        ? {
            initialMessage: {
              text: input.text,
              attachments: toChatAttachments(input.attachments),
              ...messageContext(input.text, environmentId, input.threadMentions, input.attachments),
            },
          }
        : {}),
    }).pipe(
      Effect.mapError((cause) => new ComposerRequestError({ operation: "launchThread", cause })),
    );
    return result.threadId;
  });

  const listDraftRefs = (cwd: string) =>
    rpc.client.pipe(
      Effect.flatMap((client) => client[WS_METHODS.vcsListRefs]({ cwd })),
      Effect.map((result) =>
        result.refs.map((ref): DraftRef => ({
          name: ref.name,
          current: ref.current,
          isRemote: ref.isRemote ?? false,
          worktreePath: ref.worktreePath,
        })),
      ),
      Effect.orElseSucceed((): ReadonlyArray<DraftRef> => []),
      Effect.withSpan("ComposerApi.listDraftRefs"),
    );

  const previousWorktree = (projectId: ProjectId) =>
    Stream.unwrap(Effect.map(rpc.environmentId, shells.changes)).pipe(
      Stream.filterMap((state) => Result.fromOption(state.snapshot, () => undefined)),
      Stream.map((snapshot) => previousWorktreeOf(snapshot, projectId)),
      Stream.changesWith((a, b) => a?.worktreePath === b?.worktreePath && a?.branch === b?.branch),
    );

  const ensureScratchProject = rpc.client.pipe(
    Effect.flatMap((client) => client[WS_METHODS.projectsEnsureScratch]({})),
    Effect.map((result) => result.projectId),
    Effect.mapError((cause) => new ComposerRequestError({ operation: "ensureScratch", cause })),
    Effect.withSpan("ComposerApi.ensureScratchProject"),
  );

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
    return matchComposerThreadItems({
      shells: older.length === 0 ? scoped.shells : [...scoped.shells, ...older],
      environmentId,
      linkedEnvironments: NO_LINKED_ENVIRONMENTS,
      excludeThreadId: excludeThreadId === undefined ? null : excludeThreadId,
      query,
      now,
      threadOpens,
    }).map((item) => ({ threadId: item.thread.threadId, title: item.label }));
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

  // A fork whose reply was lost may exist; the next attempt resends it instead of making another.
  const unconfirmedFork = yield* Ref.make<{
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly commandId: CommandId;
  } | null>(null);

  const forkSideChat = Effect.fn("ComposerApi.forkSideChat")(function* (
    sourceThreadId: ThreadId,
    runtimeMode: RuntimeModeValue | null,
  ) {
    const unconfirmed = yield* Ref.get(unconfirmedFork);
    const fork =
      unconfirmed?.sourceThreadId === sourceThreadId
        ? unconfirmed
        : { sourceThreadId, targetThreadId: yield* nextThreadId, commandId: yield* nextCommandId };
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
        Effect.onExit((exit) =>
          Ref.set(
            unconfirmedFork,
            Exit.isFailure(exit) && isLostTransportCause(exit.cause) ? fork : null,
          ),
        ),
        Effect.mapError((cause) => new ComposerRequestError({ operation: "forkSideChat", cause })),
      );
    if (runtimeMode !== null) {
      yield* setRuntimeMode({ threadId: fork.targetThreadId, runtimeMode });
    }
    return fork.targetThreadId;
  });

  const captureRef = yield* Ref.make<VoiceCapture | null>(null);
  // The audio callback publishes many times a second, so listeners take activity directly.
  let activityNow = IDLE_ACTIVITY;
  const activityListeners = new Set<(activity: VoiceActivity) => void>();
  const publishActivity = (next: VoiceActivity) => {
    if (next.level === activityNow.level && next.preview === activityNow.preview) return;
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
  const transcribe = (pcm: Uint8Array, options: SpeechTranscriptionOptions) =>
    rpc.http
      .execute(
        HttpClientRequest.post("/api/voice/transcribe").pipe(
          HttpClientRequest.bodyUint8Array(
            encodeSpeechPcmRequest(pcm, options),
            "application/octet-stream",
          ),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentSpeechTranscriptionResult)),
        Effect.map((result) => result.text.trim()),
        Effect.mapError((cause) => new VoiceCaptureError({ stage: "transcribe", cause })),
      );
  const speechPost = <A, I>(
    path: string,
    body: unknown,
    schema: Schema.Codec<A, I>,
    stage: VoiceCaptureError["stage"],
  ) =>
    rpc.http
      .execute(HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.mapError((cause) => new VoiceCaptureError({ stage, cause })),
      );
  const status = rpc.http.execute(HttpClientRequest.get("/api/voice/status")).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentSpeechStatus)),
    Effect.orElseSucceed(() => null),
  );
  const voice: ComposerApi["Service"]["voice"] = {
    available: status.pipe(Effect.map((current) => current?.supported === true)),
    status,
    start: Effect.fn("ComposerApi.voice.start")(function* (microphones, options) {
      const stream = yield* Effect.tryPromise({
        try: async () => {
          // Rejects where the browser has no media devices, such as plain HTTP.
          const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
          const deviceId = preferredMicrophoneId(
            microphones,
            devices.filter((device) => device.kind === "audioinput"),
          );
          return navigator.mediaDevices.getUserMedia({
            audio: deviceId
              ? { channelCount: 1, deviceId: { exact: deviceId } }
              : { channelCount: 1 },
          });
        },
        catch: (cause) => new VoiceCaptureError({ stage: "microphone", cause }),
      });
      const capture = yield* Effect.try({
        try: (): VoiceCapture => {
          const context = new AudioContext({ sampleRate: 16_000 });
          // Small buffers keep the level meter close to the voice.
          const processor = context.createScriptProcessor(1024, 1, 1);
          const created: VoiceCapture = {
            stream,
            context,
            processor,
            chunks: [],
            transcription: options?.transcription ?? DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            abort: new AbortController(),
            live: null,
          };
          let level = 0;
          processor.onaudioprocess = (event) => {
            const chunk = new Float32Array(event.inputBuffer.getChannelData(0));
            created.chunks.push(chunk);
            created.live?.feed(chunk);
            level = nextLevel(level, chunk, context.sampleRate);
            publishActivity({ ...activityNow, level: Math.round(level * 50) / 50 });
          };
          context.createMediaStreamSource(stream).connect(processor);
          processor.connect(context.destination);
          return created;
        },
        catch: (cause) => new VoiceCaptureError({ stage: "record", cause }),
      });
      const previous = yield* Ref.getAndSet(captureRef, capture);
      if (previous) {
        previous.abort.abort();
        yield* stopCapture(previous);
      }
      publishActivity(IDLE_ACTIVITY);
      if (options?.live !== true) return;
      // Without the stream the recording still transcribes in one request when it ends.
      const access = yield* rpc.mediaAccess(SPEECH_STREAM_PATH).pipe(Effect.option);
      if (Option.isNone(access) || capture.abort.signal.aborted) return;
      if ((yield* Ref.get(captureRef)) !== capture) return;
      const live = yield* Effect.option(
        Effect.try({
          try: () =>
            openSpeechStream({
              url: withDeviceHubQuery(access.value.wsBase, access.value),
              options: capture.transcription,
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
        : yield* transcribe(pcmBytes(capture.chunks), capture.transcription);
    }).pipe(Effect.ensuring(settleActivity)),
    cancel: Ref.getAndSet(captureRef, null).pipe(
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
    models: (benchmarks) =>
      rpc.http
        .execute(
          HttpClientRequest.get(
            benchmarks ? "/api/voice/models?benchmarks=1" : "/api/voice/models",
          ),
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentSpeechModels)),
          Effect.mapError((cause) => new VoiceCaptureError({ stage: "models", cause })),
        ),
    downloadModel: (modelId) =>
      speechPost(
        "/api/voice/models/download",
        { modelId },
        EnvironmentSpeechModelDownload,
        "download",
      ),
    selectModel: (modelId) =>
      speechPost("/api/voice/models/select", { modelId }, Schema.Unknown, "download").pipe(
        Effect.asVoid,
      ),
    cancelModelDownload: (modelId) =>
      speechPost("/api/voice/models/cancel", { modelId }, Schema.Unknown, "download").pipe(
        Effect.asVoid,
      ),
  };

  const refreshWorkspace = Effect.fn("ComposerApi.refreshWorkspace")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string;
  }) {
    const client = yield* rpc.client;
    const environmentId = yield* rpc.environmentId;
    const result = yield* client[WS_METHODS.serverRefreshProviders]({
      instanceId: input.instanceId,
      cwd: input.cwd,
      workspaceSnapshotsOnDemand: true,
      ...(servers.subscription.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
      ...(servers.subscription.providerCatalogsOnDemand === true
        ? { providerCatalogsOnDemand: true }
        : {}),
    });
    yield* servers.recordProviderRefresh(environmentId, {
      instanceId: input.instanceId,
      cwd: input.cwd,
      fresh: false,
      providers: result.providers,
      startedProvider: undefined,
    });
  });

  const limitRecovery = (threadId: ThreadId) =>
    Stream.unwrap(Effect.map(rpc.environmentId, shells.changes)).pipe(
      Stream.filterMap((state) => Result.fromOption(state.snapshot, () => undefined)),
      Stream.map((snapshot) => {
        const thread = snapshot.threads.find((candidate) => candidate.id === threadId);
        return thread === undefined ? null : limitRecoveryNoticeOf(thread);
      }),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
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
      Effect.map(rpc.environmentId, (environmentId) =>
        servers.config(environmentId).pipe(
          Stream.map((config) => {
            const status = config?.providers.find((p) => p.instanceId === instanceId);
            return status === undefined ? null : providerStatusNoticeOf(environmentId, status);
          }),
        ),
      ),
    ).pipe(Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)));

  const refreshProviderStatus = (instanceId: ProviderInstanceId) =>
    rpc.client.pipe(
      Effect.flatMap((client) =>
        client[WS_METHODS.serverRefreshProviders]({ instanceId, refreshModels: true }),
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
    function* (input: { readonly projectId: ProjectId; readonly action: "cancel" | "retry" }) {
      const client = yield* rpc.client;
      const payload = { projectId: input.projectId };
      yield* input.action === "cancel"
        ? client[WS_METHODS.projectCloneCancel](payload)
        : client[WS_METHODS.projectCloneRetry](payload);
    },
    Effect.mapError((cause) => new ComposerRequestError({ operation: "projectClone", cause })),
  );

  return {
    catalog,
    limitRecovery,
    updateLimitRecovery,
    providerStatus,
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
    restartAgentSession,
    notices,
    retryConnection: (environmentId) => environments.retry(environmentId),
    disconnect: (environmentId) => environments.setEnabled(environmentId, false),
    voice,
    loadDraft: (key) =>
      Effect.suspend(() => {
        const pending = pendingDrafts.get(key);
        return pending === undefined ? draftStore(key).get : Effect.succeedSome(pending);
      }),
    saveDraft,
    listStash: readStash,
    saveStash: Effect.fn("ComposerApi.saveStash")(function* (input) {
      const entry = yield* makeStashEntry(input);
      const current = yield* readStash;
      return yield* writeStash([entry, ...current].slice(0, MAX_STASH_ENTRIES));
    }),
    removeStash: (id) =>
      readStash.pipe(Effect.flatMap((current) => writeStash(current.filter((e) => e.id !== id)))),
    sendPrompt,
    launchThread,
    listDraftRefs,
    previousWorktree,
    ensureScratchProject,
    setRuntimeMode,
  } satisfies ComposerApi["Service"];
});

export const layer = Layer.effect(ComposerApi, make);

/* oxlint-disable t3code/no-untranslated-copy -- memory fixtures stand in for server-authored data */
// Written as the wire carries it; decoding brands its ids.
const MEMORY_COMPOSER_CATALOG = Schema.decodeSync(ComposerCatalog)({
  freshContextSupported: true,
  multipleModelsSupported: true,
  environmentId: "env-local",
  serverVersion: null,
  providers: [
    {
      instanceId: "devReplay",
      driver: "devReplay",
      displayName: "Replay (dev)",
      supportedRuntimeModes: [],
      showInteractionModeToggle: true,
      models: [{ slug: "showcase", name: "Showcase", descriptors: [] }],
      skills: [
        {
          name: "review",
          displayName: "Review",
          description: "Review the current diff",
          path: "/skills/review/SKILL.md",
          enabled: true,
        },
      ],
      slashCommands: [{ name: "compact", description: "Summarize the conversation" }],
    },
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      supportedRuntimeModes: ["approval-required", "auto", "full-access"],
      showInteractionModeToggle: true,
      models: [
        {
          slug: "gpt-5",
          name: "GPT-5",
          descriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
            { id: "fastMode", label: "Fast mode", type: "boolean", currentValue: false },
          ],
        },
      ],
      skills: [],
      slashCommands: [{ name: "usage-limits", description: "Show this provider's usage limits" }],
    },
  ],
});

const MEMORY_THREADS = Schema.decodeSync(Schema.Array(ThreadMention))([
  { threadId: "thread-1", title: "Try Effect UI" },
]);

/* oxlint-enable t3code/no-untranslated-copy */

export interface ComposerApiMemoryOptions {
  readonly catalog?: ComposerCatalog;
  readonly threads?: ReadonlyArray<ThreadMention>;
  readonly suggestion?: string;
  readonly onSend?: (input: SendPromptInput) => void;
  readonly onLaunch?: (input: LaunchThreadInput) => void;
  /** The banner stack's environment state, so a test can drive offline and update notices. */
  readonly notices?: Stream.Stream<ComposerEnvironmentNotices>;
  readonly onRetryConnection?: (environmentId: EnvironmentId) => void;
  /** Dictation in place of the microphone and transcriber, which tests never touch. */
  readonly voice?: Partial<ComposerApi["Service"]["voice"]>;
}

export const makeMemory = (options?: ComposerApiMemoryOptions) =>
  Layer.effect(
    ComposerApi,
    Effect.gen(function* () {
      const drafts = yield* Ref.make(new Map<string, StoredDraft>());
      const stash = yield* Ref.make<ReadonlyArray<StashEntry>>([]);
      // With a memory T3Server alongside, sends reach its thread so app-level tests see replies.
      const server = yield* Effect.serviceOption(T3Server.T3Server);
      let launched = 0;
      return {
        catalog: Stream.succeed(options?.catalog ?? MEMORY_COMPOSER_CATALOG),
        loadDraft: (key) =>
          Ref.get(drafts).pipe(Effect.map((map) => Option.fromNullishOr(map.get(key)))),
        saveDraft: (key, draft) =>
          Ref.update(drafts, (map) => {
            const next = new Map(map);
            if (draft.text.length === 0 && draft.attachments.length === 0) next.delete(key);
            else next.set(key, draft);
            return next;
          }),
        listStash: Ref.get(stash),
        saveStash: (input) =>
          makeStashEntry(input).pipe(
            Effect.flatMap((entry) => Ref.updateAndGet(stash, (list) => [entry, ...list])),
          ),
        removeStash: (id) => Ref.updateAndGet(stash, (list) => list.filter((e) => e.id !== id)),
        sendPrompt: (input) =>
          Effect.sync(() => options?.onSend?.(input)).pipe(
            Effect.andThen(
              Option.match(server, {
                onNone: () => Effect.void,
                onSome: (t3) =>
                  t3.sendMessage({
                    threadId: input.threadId,
                    text: input.text,
                    provider: input.provider,
                    model: input.model,
                    attachments: input.attachments,
                  }),
              }),
            ),
            Effect.catchTags({
              T3ServerRequestError: (cause) =>
                Effect.fail(new ComposerRequestError({ operation: "sendPrompt", cause })),
            }),
          ),
        launchThread: (input, threadId) =>
          Effect.sync(() => {
            options?.onLaunch?.(input);
            launched += 1;
            return threadId ?? ThreadId.make(`thread-launched-${launched}`);
          }),
        listDraftRefs: () => Effect.succeed([]),
        previousWorktree: () => Stream.succeed(null),
        ensureScratchProject: Effect.fail(
          new ComposerRequestError({ operation: "ensureScratch", cause: "no scratch project" }),
        ),
        setRuntimeMode: () => Effect.void,
        refreshWorkspace: () => Effect.void,
        limitRecovery: () => Stream.succeed(null),
        updateLimitRecovery: () => Effect.void,
        providerStatus: () => Stream.succeed(null),
        refreshProviderStatus: () => Effect.void,
        projectClone: () => Stream.succeed(null),
        projectCloneAction: () => Effect.void,
        searchThreads: (query) =>
          Effect.succeed(
            query.trim().length < 2
              ? []
              : (options?.threads ?? MEMORY_THREADS).filter((thread) =>
                  thread.title.toLowerCase().includes(query.trim().toLowerCase()),
                ),
          ),
        searchProjects: () => Effect.succeed([]),
        promptSuggestion: () =>
          options?.suggestion === undefined ? Stream.empty : Stream.succeed(options.suggestion),
        forkSideChat: () => Effect.succeed(ThreadId.make("thread-side-1")),
        restartAgentSession: () => Effect.void,
        notices: () => options?.notices ?? Stream.succeed(NO_NOTICES),
        retryConnection: (environmentId) =>
          Effect.sync(() => options?.onRetryConnection?.(environmentId)),
        disconnect: () => Effect.void,
        voice: {
          available: Effect.succeed(false),
          status: Effect.succeed(null),
          start: () => Effect.void,
          activity: Stream.succeed(IDLE_ACTIVITY),
          stop: Effect.succeed(""),
          stopRecording: Effect.succeed(null),
          cancel: Effect.void,
          cleanUp: (request) => Effect.succeed(request.transcript),
          models: () => Effect.succeed({ models: [] }),
          downloadModel: () => Effect.succeed({ models: [] }),
          selectModel: () => Effect.void,
          cancelModelDownload: () => Effect.void,
          ...options?.voice,
        },
      } satisfies ComposerApi["Service"];
    }),
  );

export const layerMemory = makeMemory();
