import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  CommandId,
  EnvironmentId,
  RunId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentContextRecord,
  PreviewAnnotationContextRecord,
  ResponseContextRecord,
  ReviewCommentContextRecord,
  TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  EnvironmentIdentificationMode,
  TimestampFormat,
  VoiceMicrophoneEntry,
} from "@t3tools/contracts/settings";
import { OrchestrationV2LimitRecovery } from "@t3tools/contracts/orchestrationV2";
import { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import {
  ServerProviderSubProvider,
  ServerProviderUpdateRequiredModel,
  ServerProviderVersionAdvisory,
} from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";

import { UploadedAttachment } from "../../model.ts";

/**
 * The context a draft cites by reference and sends as records: preview annotations, terminal
 * excerpts, review comments and mentioned machines.
 */
export const CitedContextRecord = Schema.Union([
  PreviewAnnotationContextRecord,
  TerminalContextRecord,
  ReviewCommentContextRecord,
  EnvironmentContextRecord,
]);
export type CitedContextRecord = typeof CitedContextRecord.Type;

export const RuntimeModeValue = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeModeValue = typeof RuntimeModeValue.Type;

export const InteractionModeValue = Schema.Literals(["default", "plan"]);
export type InteractionModeValue = typeof InteractionModeValue.Type;

export const DispatchModeValue = Schema.Literals(["auto", "queue", "steer"]);
export type DispatchModeValue = typeof DispatchModeValue.Type;

export const ModelOptionSelection = Schema.Struct({
  id: Schema.String,
  value: Schema.Union([Schema.String, Schema.Boolean]),
});
export type ModelOptionSelection = typeof ModelOptionSelection.Type;

export const ComposerSkill = Schema.Struct({
  name: Schema.String,
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  shortDescription: Schema.optional(Schema.String),
  scope: Schema.optional(Schema.String),
  path: Schema.String,
  enabled: Schema.Boolean,
  userInvocable: Schema.optional(Schema.Boolean),
});
export type ComposerSkill = typeof ComposerSkill.Type;

export const ComposerSlashCommand = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  hint: Schema.optional(Schema.String),
});
export type ComposerSlashCommand = typeof ComposerSlashCommand.Type;

export const ComposerCatalogModel = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  shortName: Schema.optional(Schema.String),
  descriptors: Schema.Array(ProviderOptionDescriptor),
  /** The provider marks the model newly added; the picker badges it. */
  badge: Schema.optional(Schema.Literal("new")),
  /** The provider lists the model but cannot run it now. */
  isUnavailable: Schema.optional(Schema.Boolean),
  /** What the provider wants users to know before they pick this model, in plain text. */
  notice: Schema.optional(Schema.String),
  /** The backend it runs on, one of its provider's `subProviders`. */
  subProvider: Schema.optional(Schema.String),
  /** It hears audio, so a recording can be attached instead of transcribed. */
  supportsAudioInput: Schema.optional(Schema.Boolean),
});
export type ComposerCatalogModel = typeof ComposerCatalogModel.Type;

/** A provider's skills and commands for one workspace, which replace its machine-wide lists. */
export const ComposerWorkspaceCatalog = Schema.Struct({
  cwd: Schema.String,
  skills: Schema.Array(ComposerSkill),
  slashCommands: Schema.Array(ComposerSlashCommand),
});
export type ComposerWorkspaceCatalog = typeof ComposerWorkspaceCatalog.Type;

export const ComposerCatalogProvider = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: Schema.String,
  displayName: Schema.String,
  supportedRuntimeModes: Schema.Array(RuntimeModeValue),
  showInteractionModeToggle: Schema.Boolean,
  models: Schema.Array(ComposerCatalogModel),
  skills: Schema.Array(ComposerSkill),
  slashCommands: Schema.Array(ComposerSlashCommand),
  workspaces: Schema.optional(Schema.Array(ComposerWorkspaceCatalog)),
  /** Off in settings: the picker leaves out its tab and models. */
  enabled: Schema.Boolean,
  /** apps/web's isProviderInstancePickerReady: the picker offers its models. */
  pickerReady: Schema.Boolean,
  /** apps/web's describeUnavailableInstance, for a provider that isn't picker-ready. */
  unavailableLabel: Schema.optional(Schema.String),
  /** apps/web's shouldOfferModelPickerSetup: it needs installing or signing in, which setup does. */
  offersSetup: Schema.Boolean,
  /** apps/web's getProviderStatusMessage, left marked for the view's locale. */
  statusMessage: Schema.String,
  /** Backends its models run on, which the picker lists as sections. */
  subProviders: Schema.optional(Schema.Array(ServerProviderSubProvider)),
  /** Models it offers once updated, which the picker names in an update notice. */
  updateRequiredModels: Schema.optional(Schema.Array(ServerProviderUpdateRequiredModel)),
  versionAdvisory: Schema.optional(ServerProviderVersionAdvisory),
});
export type ComposerCatalogProvider = typeof ComposerCatalogProvider.Type;

export const ComposerCatalog = Schema.Struct({
  providers: Schema.Array(ComposerCatalogProvider),
  freshContextSupported: Schema.Boolean,
  /** Each new thread gets its own worktree, so one prompt can start on several models. */
  multipleModelsSupported: Schema.Boolean,
  /** The connected environment, which thread mentions name. */
  environmentId: EnvironmentId,
  /** Picks the send button's Dev or Nightly artwork, as the sidebar's stage backdrop. */
  serverVersion: Schema.NullOr(Schema.String),
  /** The server's resolved keymap, with the user's overrides. */
  keybindings: Schema.optional(ResolvedKeybindingsConfig),
  /** The largest file the server takes as an attachment; null when it takes no uploads. */
  fileAttachmentMaxBytes: Schema.NullOr(Schema.Number),
  /** The route that holds uploads to the usual cap; absent or null when direct. */
  indirectUploadRoute: Schema.optional(Schema.NullOr(Schema.Literals(["t3-connect", "other"]))),
});
export type ComposerCatalog = typeof ComposerCatalog.Type;

export const ComposerSettings = Schema.Struct({
  sendShortcut: Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"]),
  followUpBehavior: Schema.Literals(["queue", "steer"]),
  showSkillsInSlashMenu: Schema.Boolean,
  identificationMode: EnvironmentIdentificationMode,
  /** The saved microphone order dictation records from. */
  microphones: Schema.Array(VoiceMicrophoneEntry),
  timestampFormat: TimestampFormat,
  /** The dictation chord's mode: toggle, hold to talk, or both by how long it is held. */
  voiceShortcutMode: Schema.Literals(["auto", "hold", "toggle"]),
  /** Rich text styling in the prompt: Markdown shown as formatting, lists and code blocks. */
  richText: Schema.Boolean,
  /** How the model picker's trigger shows reasoning effort: its level's name, or bars. */
  effortDisplay: Schema.Literals(["label", "bars"]),
  /** Usage limit bars fill with what is used, not drain what is left. */
  usageLimitsShowUsed: Schema.Boolean,
});
export type ComposerSettings = typeof ComposerSettings.Type;

export const DEFAULT_COMPOSER_SETTINGS: ComposerSettings = {
  sendShortcut: "enter",
  followUpBehavior: "steer",
  showSkillsInSlashMenu: true,
  identificationMode: "artwork",
  microphones: [],
  timestampFormat: "locale",
  voiceShortcutMode: "auto",
  richText: true,
  effortDisplay: "label",
  usageLimitsShowUsed: false,
};

/** Small image thumbnails by attachment id, kept so a restored draft shows its pictures. */
const AttachmentPreviews = Schema.optional(Schema.Record(Schema.String, Schema.String));

/**
 * apps/web's metadata-only file marker: a file still uploading when the draft was saved. Its
 * bytes don't outlive the page, so it reloads as a chip to attach again.
 */
export const StoredDraftFile = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  /** The chips in the draft's text that stand for it. */
  replaces: Schema.Array(Schema.String),
  /** An unfinished image's prepared bytes, as apps/web keeps them, so a reload sends it again. */
  dataUrl: Schema.optional(Schema.String),
});
export type StoredDraftFile = typeof StoredDraftFile.Type;

/**
 * apps/web's persisted image bytes: an uploaded image's prepared file as a data URL, by
 * attachment id, so the draft can upload it again, as when it moves to another machine.
 */
const AttachmentImageBytes = Schema.optional(Schema.Record(Schema.String, Schema.String));

export const StoredDraft = Schema.Struct({
  text: Schema.String,
  attachments: Schema.Array(UploadedAttachment),
  previews: AttachmentPreviews,
  imageBytes: AttachmentImageBytes,
  files: Schema.optional(Schema.Array(StoredDraftFile)),
});
export type StoredDraft = typeof StoredDraft.Type;

/** A provider instance and one of its models. */
export const ModelChoice = Schema.Struct({ provider: ProviderInstanceId, model: Schema.String });
export type ModelChoice = typeof ModelChoice.Type;

export const ModelFavorite = ModelChoice;

/** The model picker's tab: the favorites, or one provider instance. */
export const PickerTab = Schema.Union([Schema.Literal("favorites"), ProviderInstanceId]);
export type PickerTab = typeof PickerTab.Type;
export type ModelFavorite = typeof ModelFavorite.Type;

/** A thread the prompt links to; sent as a context record so the agent can read it. */
export const ThreadMention = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** A linked machine the thread lives on; absent for the composer's own. */
  environmentId: Schema.optional(EnvironmentId),
  /** This thread's own side chat, which the `@` list names as one. */
  sideChat: Schema.optional(Schema.Boolean),
});
export type ThreadMention = typeof ThreadMention.Type;

/** A thread the `@` search found: a mention once picked. */
export const ThreadSearchResult = Schema.Struct({
  ...ThreadMention.fields,
  /** Found only by allowing for a typo in the query. */
  matchedByTypo: Schema.optional(Schema.Boolean),
});
export type ThreadSearchResult = typeof ThreadSearchResult.Type;

/**
 * apps/web's draft `terminalContexts`, `previewAnnotations`, `threadContexts` and `replyTo`: the
 * context a draft's chips stand for, kept beside its text so a reload still sends it.
 */
export const DraftContext = Schema.Struct({
  annotations: Schema.Array(CitedContextRecord),
  threadMentions: Schema.Array(ThreadMention),
  replyTo: Schema.NullOr(ResponseContextRecord),
});
export type DraftContext = typeof DraftContext.Type;

export const StashEntry = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(UploadedAttachment),
  previews: AttachmentPreviews,
  imageBytes: AttachmentImageBytes,
  files: Schema.optional(Schema.Array(StoredDraftFile)),
  /** apps/web's stash entry `records`: the context its chips cite. */
  context: Schema.optional(DraftContext),
  /** apps/web's `secretEnvironmentId`: the machine whose files its saved keys name. */
  secretEnvironmentId: Schema.optional(EnvironmentId),
});
export type StashEntry = typeof StashEntry.Type;

/** Another project on the thread's machine, which `@` inserts as its folder. */
export const ProjectMention = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  path: Schema.String,
});
export type ProjectMention = typeof ProjectMention.Type;

export const PullRequestMention = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  repository: Schema.String,
  state: Schema.String,
  isDraft: Schema.Boolean,
});
export type PullRequestMention = typeof PullRequestMention.Type;

export const WorkspaceStrategy = Schema.Union([
  Schema.Struct({ type: Schema.Literal("root"), branch: Schema.optional(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktreePath: Schema.String,
    branch: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    /** Absent while the project's git status is unknown: the server checks it and picks one. */
    baseRef: Schema.optionalKey(Schema.String),
    /** The base a plain folder's repositories start from, when the server finds it is one. */
    plainProjectBaseRef: Schema.optionalKey(Schema.String),
    branch: Schema.optional(Schema.String),
    /** Start from the base branch's remote commit. */
    startFromOrigin: Schema.optional(Schema.Boolean),
    /** Tracked repositories to give a worktree; absent leaves the choice to the server. */
    repositories: Schema.optional(Schema.Array(Schema.Struct({ path: Schema.String }))),
  }),
]);
export type WorkspaceStrategy = typeof WorkspaceStrategy.Type;

export const LaunchThreadInput = Schema.Struct({
  projectId: ProjectId,
  provider: ProviderInstanceId,
  model: Schema.String,
  modelOptions: Schema.Array(ModelOptionSelection),
  runtimeMode: RuntimeModeValue,
  interactionMode: InteractionModeValue,
  workspace: WorkspaceStrategy,
  text: Schema.String,
  attachments: Schema.Array(UploadedAttachment),
  threadMentions: Schema.Array(ThreadMention),
  /** The language the thread's first title is written in until one is generated. */
  locale: Schema.optional(Schema.String),
  /** A group draft's group, which the new thread starts in. */
  group: Schema.optional(ThreadGroup),
});
export type LaunchThreadInput = typeof LaunchThreadInput.Type;

export const SendPromptInput = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String,
  provider: ProviderInstanceId,
  model: Schema.String,
  modelOptions: Schema.Array(ModelOptionSelection),
  attachments: Schema.Array(UploadedAttachment),
  dispatchMode: DispatchModeValue,
  freshContext: Schema.Boolean,
  threadMentions: Schema.Array(ThreadMention),
  /** Preview annotations and terminal excerpts the text cites. */
  annotations: Schema.optionalKey(Schema.Array(CitedContextRecord)),
  /** The response this message replies to. */
  replyTo: Schema.optionalKey(ResponseContextRecord),
  /** Send `/compact` first so the message starts from summarized history. */
  compactFirst: Schema.Boolean,
  /** apps/web's titleSeed: the server generates the thread's title from this message. */
  titleSeed: Schema.optionalKey(Schema.String),
  /**
   * apps/web persistThreadSettingsForNextTurn: what the thread saves before the message goes, each
   * only where it differs from the thread's: the project folder's checked-out branch (the thread
   * then works in that folder), the composer's permission mode, and the default interaction mode.
   */
  nextTurn: Schema.optionalKey(
    Schema.Struct({
      branch: Schema.optionalKey(Schema.String),
      runtimeMode: Schema.optionalKey(RuntimeModeValue),
      interactionMode: Schema.optionalKey(InteractionModeValue),
    }),
  ),
});
export type SendPromptInput = typeof SendPromptInput.Type;

/** A side chat message whose send went unanswered, kept until it is confirmed or forgotten. */
export const SideChatAttempt = Schema.Struct({
  sourceThreadId: ThreadId,
  commandId: CommandId,
  turnKey: Schema.NullOr(Schema.String),
});
export type SideChatAttempt = typeof SideChatAttempt.Type;

/** apps/web's environment connection presentation phases, short of connected. */
export const ConnectionPhase = Schema.Literals([
  "available",
  "offline",
  "connecting",
  "reconnecting",
  "error",
]);

/** What the composer's banner stack knows about its own environment. */
export const ComposerEnvironmentNotices = Schema.Struct({
  /** Null while the environment is connected. */
  connection: Schema.NullOr(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      phase: ConnectionPhase,
      error: Schema.NullOr(Schema.String),
      /** Reconnecting because the host has not approved this device yet; `error` says where. */
      awaitingApproval: Schema.Boolean,
      /** The T3 Connect sign-in never loaded; only a reload recovers it. */
      signInMissing: Schema.Boolean,
      /** client-runtime's diagnosis headline as a marked message, resolved by the view. */
      headline: Schema.NullOr(Schema.String),
      canDisconnect: Schema.Boolean,
    }),
  ),
  /** A server update that is running or failed; idle ones are offered by the sidebar instead. */
  serverUpdate: Schema.NullOr(
    Schema.Struct({
      status: Schema.Literals(["running", "failed"]),
      stage: Schema.Literals(["downloading", "installing", "resuming"]),
      targetVersion: Schema.String,
      /** A failed update's reason, as marked text the view resolves. */
      message: Schema.NullOr(Schema.String),
      /** The environment's label when several are registered, so the title names the server. */
      serverName: Schema.NullOr(Schema.String),
      /** A failed update can run again from here: apps/web's banner Retry. */
      retry: Schema.Boolean,
    }),
  ),
});
export type ComposerEnvironmentNotices = typeof ComposerEnvironmentNotices.Type;

/** apps/web's usage-limit recovery inputs for a thread whose latest run hit a usage limit. */
export const LimitRecoveryNotice = Schema.Struct({
  runId: RunId,
  errorCode: Schema.NullOr(Schema.String),
  resetAt: Schema.NullOr(Schema.String),
  /** A continuation refused right after the reset, which recovery retries after a backoff. */
  isRetry: Schema.optional(Schema.Boolean),
  stoppedAt: Schema.String,
  settled: Schema.Boolean,
  /** The server refuses recovery changes while a request waits for an answer. */
  requestPending: Schema.Boolean,
  snoozedUntil: Schema.NullOr(Schema.String),
  recovery: Schema.NullOr(OrchestrationV2LimitRecovery),
});
export type LimitRecoveryNotice = typeof LimitRecoveryNotice.Type;

/** apps/web's useCodexCliNotice: the composer's ChatGPT connection, which can switch to the Codex CLI. */
export const CodexCliNoticeTarget = Schema.Struct({
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
});
export type CodexCliNoticeTarget = typeof CodexCliNoticeTarget.Type;

/** apps/web's ProviderStatusBanner inputs for the composer's provider. */
export const ProviderStatusNotice = Schema.Struct({
  /** getProviderStatusBannerKey, scoped to the environment: a dismissal hides this exact state. */
  key: Schema.String,
  instanceId: ProviderInstanceId,
  providerName: Schema.String,
  kind: Schema.Literals(["unauthenticated", "broken", "unsupported", "status"]),
  version: Schema.String,
  variant: Schema.Literals(["warning", "error"]),
  status: Schema.String,
  /** Marked or server-written text; the view resolves it. */
  message: Schema.String,
  hasSetup: Schema.Boolean,
  /** apps/web's welcomeSetupFor: what Welcome can do for it, when this session may manage agents. */
  welcomeSetup: Schema.NullOr(Schema.Literals(["install", "signIn"])),
  /** Welcome guides only the first-class rows; another instance opens its provider settings. */
  welcomeGuided: Schema.Boolean,
  environmentId: EnvironmentId,
  /** The environment's name, or null for this computer. */
  computer: Schema.NullOr(Schema.String),
});
export type ProviderStatusNotice = typeof ProviderStatusNotice.Type;

export const ProjectCloneNotice = ProjectCloneSnapshot;
export type ProjectCloneNotice = typeof ProjectCloneNotice.Type;
