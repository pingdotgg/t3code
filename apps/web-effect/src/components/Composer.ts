import { codexCliNoticeHidden, hideCodexCliNotice } from "@t3tools/client-runtime/codex-cli-switch";
import { AppClock, appClockMs } from "../lib/appClock.ts";
import {
  composerRequiresModifier,
  composerShortcutEmpty,
} from "@t3tools/client-runtime/composer-shortcut-context";
import { textDirection } from "@t3tools/shared/textDirection";
import { StickyModelOptions, withStickyOptions } from "./composer/stickyModelOptions.ts";
import { persistDraftContext, readDraftContext } from "./composer/draftContext.ts";
import { TypeIntoPromptFromHint } from "./composer/hintKeys.ts";
import {
  PendingQuestionDrafts,
  readQuestionFiles,
  ReturnedQuestionAnswers,
  type ReturnedQuestion,
  saveQuestionFiles,
  type SavedQuestionFile,
  withQuestionDraft,
} from "./composer/questionDrafts.ts";
import { appendUnsentAnswers } from "@t3tools/client-runtime/state/thread-requests";
import {
  shortcutValuesKey,
  ThreadShortcutContext,
  type ShortcutValues,
} from "./threadShortcutContext.ts";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import {
  composerSearchQuery,
  isComposerMenuShown,
  settleComposerSearch,
} from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import { codeLanguageEntry } from "@t3tools/client-runtime/composer-editor/code-languages";
import {
  endsWithDividerOrClosedCodeBlock,
  richTextAppendBoundary,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { readDraftSelection } from "@t3tools/client-runtime/composer-editor/selection";
import { formatComposerModelMention } from "@t3tools/client-runtime/composer-model-mentions";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { nextPastedTextFileName } from "@t3tools/client-runtime/text-paste";
import type { IndirectUploadRoute } from "@t3tools/client-runtime/connection";
import {
  fileAttachmentTooLargeMessage,
  fileFitsUploadLimit,
  formatAttachmentSize,
  uploadTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import {
  getSpeechModelDownloadOutcome,
  resolveTranscriptCommit,
} from "@t3tools/client-runtime/voice-input";
import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from "@t3tools/contracts/assistantCitations";
import {
  type ComposerContextRecord,
  type PreviewAnnotationContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type EnvironmentSpeechModel, SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import { MODEL_PICKER_JUMP_KEYBINDING_COMMANDS } from "@t3tools/contracts/keybindings";
import { OrchestrationV2LimitRecoveryUpdate } from "@t3tools/contracts/orchestrationV2";
import { ProviderConsumeResetCreditInput } from "@t3tools/contracts/providerUsageLimits";
import {
  ChatAttachmentId,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type SnapShotSource,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { type ClientSettings, VoiceMicrophoneEntry } from "@t3tools/contracts/settings";
import { type ServerConfig, type ProviderRuntimeModeLimit } from "@t3tools/contracts/server";
import { chooseSetupSpeechModel, voiceMessageDuration } from "@t3tools/shared/speech";
import { codexArtifactTemplatePromptToAppend } from "@t3tools/shared/codexArtifactTemplates";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
  replaceComposerContextReferencesWithCaret,
  environmentContextRecord,
  stripAttachmentOnlyBootstrapPrompt,
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { matchComposerEnvironmentItems } from "@t3tools/client-runtime/composerThreadItems";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import {
  composerPullRequestsFromLinks,
  type ComposerPullRequestMatch,
  withLinkedComposerPullRequestsFirst,
} from "@t3tools/shared/composerPullRequestMatches";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import { videoMimeType } from "@t3tools/shared/video";
import {
  isForkComposerCommand,
  isTriggerAtPromptStart,
  parseSideChatCommand,
  type ComposerTrigger,
  serializeComposerFileLink,
} from "@t3tools/shared/composerTrigger";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  FORGET_SIDE_CHAT_ATTEMPT,
  FORGET_SIDE_CHAT_WARNING,
  SIDE_CHAT_UNCONFIRMED,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { Confirmations } from "../ui/Confirmations.ts";
import {
  FORK_UNAVAILABLE,
  SEND_REPEAT_STOP_GUARD_MS,
  stopPressRepeatsSend,
} from "@t3tools/client-runtime/state/composer-dispatch";
import {
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  isUsageLimitsCommand,
  USAGE_LIMITS_COMMAND,
} from "@t3tools/shared/usageLimits";
import {
  isClaudeUltrathinkPrompt,
  normalizeSelectionOptions,
  trimMessageText,
} from "@t3tools/shared/model";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import {
  providerSkillHasFile,
  isProviderSkillUserInvocable,
  providerSkillInstructions,
  skillReloadRefresh,
} from "@t3tools/client-runtime/providerSkills";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  ArrowRight,
  Check,
  CircleAlert,
  ChevronLeft,
  CornerUpRight,
  File as FileIcon,
  Folder as FolderIcon,
  Image as ImageIcon,
  KeyRound,
  ListPlus,
  Minimize2,
  Paperclip,
  Play,
  RefreshCw,
  X,
} from "lucide";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as ThreadApi from "../services/ThreadApi.ts";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Duration from "effect/Duration";

import { ResolveComposerDrop } from "./desktop/drag/composerFolderDrop.ts";
import {
  CheckFolderPicking,
  MakeLocalPreview,
  PickComposerFolder,
  PlayUploadedVideo,
  ResolveLocalFilePaths,
  ShowUploadedDraftImages,
  ImportDroppedThread,
  ImportPastedAttachment,
  PreparePastedContext,
  CheckStashThreadMentions,
  ResolveDroppedThreads,
} from "./composer/attachmentCommands.ts";
import { importPastedContext, pastedForeignThreads } from "./composer/contextPaste.ts";
import { formatContextWindowTokens } from "./thread/details/usageLogic.ts";
import { SnapShotDetails } from "./thread/SnapShotDetails.ts";
import { THREAD_DRAG_TYPE, THREADS_DRAG_TYPE, threadsOfDragData } from "./sidebar/SidebarRows.ts";
import { I18n } from "../i18n/I18n.ts";
import { ReloadPage } from "./app/reloadPage.ts";
import { workspaceAreaAttrs } from "./app/workspaceFocus.ts";
import {
  currentPlatform,
  DEFAULT_RESOLVED_KEYBINDINGS,
  type KeyPressLike,
  resolveShortcutCommand,
  RICH_TEXT_FORMATTING_CHORDS,
  shortcutLabelForCommand,
} from "../lib/keybindings.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { isFileQuoteReviewComment } from "@t3tools/shared/reviewCommentFormat";
import { asText, localeOf, messagesFor, storedMessages } from "../i18n/messages.ts";
import {
  isHeicImageFile,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  prepareImageForAttachment,
} from "../lib/imageCompression.ts";
import type { UploadedAttachment } from "../model.ts";
import { AppRoute } from "../routes.ts";
import { clearEmptyProjectDraftSessions, draftIdOfComposerKey } from "./sidebar/draftSessions.ts";
import * as ComposerApi from "../services/ComposerApi.ts";
import * as Microphone from "../services/Microphone.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as SourceControlApi from "../services/SourceControlApi.ts";
import * as T3Server from "../services/T3Server.ts";
import { FilesApi } from "../services/FilesApi.ts";
import { environmentRouter } from "../queries/environment.ts";
import * as AttachmentUploads from "../services/AttachmentUploads.ts";
import type { QueuedAttachmentUploadStates } from "@t3tools/client-runtime/state/attachment-upload-queue";
import { wholeUploadPercent } from "@t3tools/client-runtime/upload-progress";
import { errorI18nMessage, resolveMarkedText } from "@t3tools/client-runtime/errors";
import * as SnapShots from "../services/desktop/SnapShots.ts";
import { soundCaptures } from "./desktop/snapshot/snapShotSound.ts";
import { type PreviewFileDelivery, PreviewComposerInbox } from "./preview/PreviewComposerInbox.ts";
import {
  cleansUp,
  cleanUpTranscript,
  composerVoiceAvailable,
  disconnectedVoiceLabel,
  localVoiceEnvironment,
  finishDictation,
  interruptedVoiceError,
  PrewarmDictation,
  preferredSpeechLanguages,
  retryDictation,
  startDictation,
  startRawRecording,
  VOICE_DESTINATION_DISCONNECTED_TOAST_ID,
  voiceErrorOf,
} from "./desktop/speech/dictation.ts";
import type { AppleSpeechError } from "./desktop/speech/appleSpeech.ts";
import { resolveStageLabel, resolveStageVariant, StageBackdrop } from "./sidebar/StageBackdrop.ts";
import {
  ListMentionablePullRequests,
  mentionQueryArgs,
} from "./pullRequest/pullRequestListQueries.ts";
import {
  Alert,
  Button,
  buttonClass,
  Dialog,
  fileTypeIconStyle,
  Kbd,
  LucideIcon,
  type LucideIconNode,
  Menu,
  Spinner,
  Toast,
  Tooltip,
} from "../ui/index.ts";
import {
  awaitingReconnectGrace,
  ComposerBannerStack,
  StashBadge,
  composerBannerItems,
  limitRecoveryView,
  projectCloneSendBlockReason,
  recoveryDeadlines,
} from "./composer/ComposerBanner.ts";
import { LiveUpdateMachines, visibleUpdateMachines } from "./composer/AutoBalanceUpdateBanner.ts";
import {
  DismissedUpdateFailures,
  NoticeUpdatesRunning,
  StoredVersionMismatchDismissals,
} from "../domain/updates/versionSkew.ts";
import { ReadAloudBar } from "./thread/ReadAloud.ts";
import { providerRuntimeModeLimitMessage } from "@t3tools/client-runtime/contract-labels";
import { composerOwnsPress } from "./composer/shortcutOwner.ts";
import { FollowUpDrafts } from "./composer/followUpDrafts.ts";
import { StickyModel } from "./composer/stickyModel.ts";
import { fallbackNoticeDismissal } from "./composer/noticeDismissals.ts";
import { runtimeModePickOf, SaveRuntimeModePick } from "./composer/runtimeModePicks.ts";
import { SaveDraftPickOptions } from "./composer/draftPicks.ts";
import {
  COMPOSER_CONTROL,
  COMPOSER_ICON_BUTTON,
  ModelPicker,
  EffortTabStopRef,
  ModelPickerRailRef,
  PermissionModeRef,
  PermissionsChip,
  type RuntimeModeReasons,
  StashDrawer,
  StashEntryRef,
  DismissOnOutsidePointer,
  SuggestionDrawer,
  WithTooltip,
} from "./composer/ComposerControls.ts";
import {
  activeTrigger,
  buildMenuItems,
  compatibleRuntimeModes,
  DEFAULT_COMPOSER_PLACEHOLDER,
  dispatchModeFor,
  editForEnter,
  editForTab,
  isRuntimeModeValue,
  menuEmptyState,
  modelKey,
  attachmentContextId,
  attachmentContextRecords,
  attachmentReference,
  insertAttachmentReferences,
  uploadsOnOtherMachine,
  insertContextReference,
  atomicReferenceDeletion,
  citationAt,
  citationCommentChanged,
  citationCommentDismissal,
  insertCitation,
  pullRequestLink,
  removeAttachmentReferenceWithCaret,
  replaceRange,
  responseContextRecord,
  isSoftwareKeyboardEnter,
  sendIntentForKey,
  snapShotSourceOf,
  triggerKey,
  continuedTriggerAfterEdit,
  triggerStateAfterCaretMove,
  triggerStateAfterEdit,
  withCitationComment,
  withoutCitation,
  type ComposerMenuItem,
  type PullRequestListProblem,
} from "../domain/composer/composerLogic.ts";
import {
  CitationCommentPopover,
  CitationCommentRef,
  CitationKeepEditingRef,
} from "./composer/ComposerCitations.ts";
import { HeldSendFailures, HeldUpload, type HeldSendFailure } from "./composer/heldSends.ts";
import { PendingFileDrops } from "./composer/pendingFileDrops.ts";
import { MountPromptEditor, type PromptEditorEvent } from "./composer/promptEditor/PromptEditor.ts";
import {
  escapeTakenBeforeDictation,
  openEscapeLayer,
  queryOnScreen,
  shouldTypeToFocusComposer,
} from "./composer/promptEditor/typeToFocus.ts";
import { citationPath, OpenCitationSource } from "../lib/markdown/citations.ts";
import {
  type ComposerCatalog,
  type ComposerCatalogProvider,
  type CitedContextRecord,
  type ComposerEnvironmentNotices,
  DEFAULT_COMPOSER_SETTINGS,
  DraftContext,
  type PullRequestMention,
  RuntimeModeValue,
  SendPromptInput,
  SideChatAttempt,
  StoredDraft,
  type StoredDraftFile,
  type ThreadMention,
} from "../domain/composer/composerSchemas.ts";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  composerImageFile,
  fileAttachmentStagingLimit,
  imageDedupKey,
  pasteDecision,
} from "./composer/attachmentFiles.ts";
import { composerImageThumbnail } from "./composer/attachmentThumbnail.ts";
import { ImageLightbox, LightboxGallery } from "../ui/ImageLightbox.ts";
import {
  ComposerAsk,
  ComposerEvents,
  ComposerMessage,
  ComposerModel,
  SideChatAnswer,
  type ComposerData,
  type ComposerPanel,
  type ComposerView,
  ComposerProps,
  DismissedPromptSuggestions,
  DismissedProviderStatuses,
  StoredCodexCliNoticeDismissals,
  linkedPromptReadyToastId,
  promptSuggestionKey,
  type PendingAttachment,
  type QuestionAttachment,
  type QuestionImport,
  type SetAsideAnswer,
  type VoiceSetupModel,
  type VoiceTarget,
  KeysInsertAt,
} from "./composer/composerState.ts";
import { AddSecretDialog, type AddedSecret } from "./composer/AddSecretDialog.ts";
import {
  DictationControl,
  DictationNotice,
  QUIET_NO_SPEECH_MS,
  VoiceLevelPill,
  VoiceSetupDialog,
} from "./composer/ComposerVoice.ts";
import { ComposerQuestionPanel, QuestionOptionRef } from "./composer/ComposerQuestionPanel.ts";
import {
  VoiceOwners,
  type VoiceJobStage,
  type VoiceOwner,
  type VoiceOwnerRequest,
} from "./composer/voiceOwners.ts";
import {
  carryDisplacedAnswer,
  withdrawDisplacedAnswer,
  moveToQuestion,
  pickOption,
  projectQuestionAnswers,
  type QuestionProgress,
  questionProgress,
  typeAnswer,
} from "../domain/composer/pendingQuestion.ts";
import { microphoneOrder, preferMicrophone } from "../domain/composer/microphones.ts";
import { LiveClientSettings } from "../queries/LiveClientSettings.ts";
import { LiveComposerCatalog } from "../queries/LiveComposerCatalog.ts";
import { GetProviderRuntimeModeLimits } from "../queries/GetProviderRuntimeModeLimits.ts";
import { LiveComposerNotices } from "../queries/LiveComposerNotices.ts";
import {
  LiveMentionableEnvironments,
  type MentionableEnvironments,
} from "./composer/environmentMentions.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { DraftReviewComments, ReviewCommentInbox } from "./composer/reviewComments.ts";
import {
  appendPendingKeys,
  type DetectedKey,
  DraftPendingKeys,
  hasDuplicateKeyNames,
  type PendingKey,
  PendingKeys,
  samePendingKey,
} from "./composer/pendingKeys.ts";
import { PastedSecretChip } from "./composer/PastedSecretChip.ts";
import { fillPendingSecretRequest, secretRequestScope } from "./thread/secretRequestFill.ts";
import {
  detectPastedSecrets,
  pastedSecretReference,
  pastedSecretReferenceFiles,
  secretRequestFailureMessage,
} from "@t3tools/client-runtime/secret-request";
import {
  ensureInlineContextReferences,
  leadingBoundary,
  removeInlineContextReference,
  withReplyReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { LazyPullRequestLinkCard } from "./pullRequest/lazyPullRequestLinkCard.ts";
import { LazyThreadChipCard } from "./thread/lazyThreadChipCard.ts";
import { addRemark, appendHandoff } from "./pullRequest/pullRequestHandoff.ts";
import { RAW_AUDIO_HINT_TOAST_ID, recordingFile } from "./composer/voiceRawAudio.ts";
import { attachRecordingToDraft } from "./composer/VoiceOwnerIndicator.ts";
import { COMPOSER_FILE_PREVIEW_DIALOG_ID } from "./app/workspaceFocus.ts";
import { PassFindToCode } from "./thread/FileLinkDialog.ts";
import { readVoiceRecording, saveVoiceRecording } from "../lib/voiceRecordingStore.ts";
import { AttachmentImage } from "./thread/AttachmentImage.ts";
import {
  contextDetailsLabel,
  ContextDetailsPopover,
  type ContextDetails,
} from "./composer/ComposerContextDetails.ts";
import { CodeLanguagePickerPopover } from "./composer/CodeLanguagePicker.ts";
import { CodexFeedbackSubmissions, upsertSubmission } from "./composer/codexFeedback.ts";
import {
  type CodexFeedbackSubmission,
  parseCodexFeedbackCommand,
} from "@t3tools/client-runtime/state/threads";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { nextId, nextMessageId } from "../lib/clientIds.ts";
import { isElectron } from "../lib/desktop.ts";
import {
  DirectSendsInFlight,
  HeldPreview,
  PendingQueuedSends,
  pendingQueuedSendOf,
} from "./composer/pendingQueuedSends.ts";
import { MeasurePermissionsFit } from "./composer/permissionsFit.ts";
import {
  isPullRequestSummaryContext,
  reviewCommentContextId,
  reviewCommentContextLabel,
  reviewCommentContextRecord,
  reviewCommentContextReference,
  type ReviewCommentContext,
} from "./panel/reviewCommentContext.ts";
import {
  adjacentPickerTab,
  currentDescriptors,
  explicitSelections,
  findCatalogModel,
  findCatalogProvider,
  describeEffort,
  enabledProviders,
  providerForCwd,
  stepReasoningEffort,
  subProviderSectionKey,
  triggerModelName,
  visibleModelRows,
  withPickerReadyProviders,
  withProviderLock,
  lockedOut,
  withSelection,
  withUnavailableSelection,
} from "./composer/modelOptions.ts";
import { focusedActiveElement, focusedClipboard } from "../lib/ownerWindow.ts";

export { ComposerEvents, ComposerMessage, ComposerModel, ComposerProps };

const PromptRef = Html.ref("ComposerPrompt", "div");

const DRAFT_SAVE_DELAY = "300 millis";
const OPTION_ADVANCE_DELAY = "200 millis";

/** apps/web's `/settings/providers?environmentId&instanceId`: one instance's settings, or the page. */
const openProviderSettings = (
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId | undefined,
) =>
  Router.push(
    AppRoute,
    AppRoute.SettingsSection({
      params: { section: "providers" },
      search: instanceId === undefined ? {} : { environmentId, instanceId },
    }),
  ).pipe(Command.asNoop);

/** apps/web's banner Set up: Welcome sets up its first-class agents on the banner's computer. */
class OpenWelcomeSetup extends Command.Service<OpenWelcomeSetup>()("t3/ComposerOpenWelcomeSetup", {
  args: { environmentId: EnvironmentId, instanceId: ProviderInstanceId },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) =>
        ({ environmentId, instanceId }) =>
          router
            .navigate(
              `/welcome?setup=${encodeURIComponent(instanceId)}#agents:${encodeURIComponent(environmentId)}`,
            )
            .pipe(Effect.as(Component.noop)),
    ),
  );
}

class SearchFiles extends Command.Service<SearchFiles>()("t3/ComposerSearchFiles", {
  args: { cwd: Schema.String, query: Schema.String },
  success: Schema.Union([ComposerMessage, Component.Noop]),
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ cwd, query }) =>
        server.searchProjectEntries({ cwd, query }).pipe(
          Effect.match({
            onSuccess: (entries) =>
              ComposerMessage.SucceededSearchFiles({ query, entries: [...entries] }),
            onFailure: () => Component.noop,
          }),
        );
    }),
  );
}

/** apps/web's `:skill` pick: the skill file's instructions, without its frontmatter. */
class ReadSkillText extends Command.Service<ReadSkillText>()("t3/ComposerReadSkillText", {
  args: { environmentId: EnvironmentId, cwd: Schema.String, path: Schema.String },
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<FilesApi>();
      return ({ environmentId, cwd, path }) =>
        route
          .effect(
            environmentId,
            Effect.flatMap(FilesApi, (files) => files.readFile({ cwd, relativePath: path })),
          )
          .pipe(
            Effect.timeout("15 seconds"),
            Effect.match({
              onSuccess: (file) =>
                ComposerMessage.ReadSkillText({
                  instructions: file.binary ? null : providerSkillInstructions(file),
                }),
              onFailure: () => ComposerMessage.ReadSkillText({ instructions: null }),
            }),
          );
    }),
  );
}

const isStorePastedSecretError = Schema.is(ThreadApi.StorePastedSecretError);

/**
 * apps/web's saveKeys: each pending key goes to the server's secret files in turn, stopping at the
 * first it does not keep. The failure is not reported further: its cause can quote the key.
 */
class StorePendingKeys extends Command.Service<StorePendingKeys>()("t3/ComposerStorePendingKeys", {
  args: {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    owner: Schema.String,
    keys: PendingKeys,
    insertAt: Schema.NullOr(KeysInsertAt),
    locale: Schema.optional(Schema.String),
  },
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi.ThreadApi>();
      return ({ environmentId, threadId, owner, keys, insertAt, locale }) =>
        Effect.gen(function* () {
          const saved: Array<{ readonly key: PendingKey; readonly file: string }> = [];
          for (const key of keys) {
            const stored = yield* route
              .effect(
                environmentId,
                Effect.flatMap(ThreadApi.ThreadApi, (api) =>
                  api.storePastedSecret(
                    key.reference === undefined
                      ? { threadId, value: Redacted.value(key.value) }
                      : { threadId, reference: key.reference },
                  ),
                ),
              )
              .pipe(Effect.exit);
            if (Exit.isFailure(stored)) {
              // A provider read can fail for a reason the user can fix, like a locked vault.
              const error = Cause.squash(stored.cause);
              const detail =
                key.reference === undefined || Cause.hasInterruptsOnly(stored.cause)
                  ? null
                  : secretRequestFailureMessage(
                      isStorePastedSecretError(error) ? error.cause : error,
                      messagesFor(locale),
                    );
              return ComposerMessage.StoredKeys({ owner, saved, failed: true, detail, insertAt });
            }
            saved.push({ key, file: stored.value.file });
          }
          return ComposerMessage.StoredKeys({
            owner,
            saved,
            failed: false,
            detail: null,
            insertAt,
          });
        });
    }),
  );
}

class SearchThreads extends Command.Service<SearchThreads>()("t3/ComposerSearchThreads", {
  args: { query: Schema.String, excludeThreadId: Schema.optional(ThreadId) },
  success: Schema.Union([ComposerMessage, Component.Noop]),
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ query, excludeThreadId }) =>
        Effect.all([api.searchThreads(query, excludeThreadId), api.searchProjects(query)]).pipe(
          Effect.match({
            onSuccess: ([threads, projects]) =>
              ComposerMessage.SucceededSearchThreads({
                query,
                threads: [...threads],
                projects: [...projects],
              }),
            onFailure: () => Component.noop,
          }),
        );
    }),
  );
}

/** Whether this device fits attached images to the provider's edge limit (on by default). */
const resizesImageAttachments = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  Stream.runHead(core.devicePreferences).pipe(
    Effect.map(
      Option.match({ onNone: () => true, onSome: (device) => device.resizeImageAttachments }),
    ),
  );

/** apps/web's attachment intake: an image becomes one providers accept (HEIC to JPEG, then size). */
const fitImageForUpload = (file: File, core: SettingsCoreApi.SettingsCoreApi["Service"]) => {
  const image = composerImageFile(file);
  return image === null
    ? Effect.succeed(file)
    : resizesImageAttachments(core).pipe(
        Effect.flatMap((resize) =>
          Effect.promise(() =>
            prepareImageForAttachment(image, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
              resize,
            }).catch(() => ({ ok: false, reason: "unreadable" }) as const),
          ),
        ),
        Effect.flatMap((result) =>
          result.ok
            ? Effect.succeed(result.file)
            : Effect.fail(
                result.reason === "unreadable"
                  ? asText(msg`'${{ name: file.name }}' could not be read as an image.`)
                  : asText(
                      msg`'${{ name: file.name }}' is too large to attach, even after compression.`,
                    ),
              ),
        ),
      );
};

class UploadFile extends Command.Service<UploadFile>()("t3/ComposerUploadFile", {
  args: {
    file: Schema.instanceOf(File),
    /** The staged tile this upload is for. */
    pendingId: Schema.optional(Schema.String),
    /** A desktop capture's id, whose tile already shows `previewUrl`. */
    snapShotId: Schema.optional(Schema.String),
    previewUrl: Schema.optional(Schema.String),
    environmentId: EnvironmentId,
    /** The draft that staged it, which finds the upload again when it remounts. */
    owner: Schema.String,
    /** Start a failed upload again rather than wait for it. */
    retry: Schema.optional(Schema.Boolean),
  },
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ file: source, pendingId, snapShotId, previewUrl, environmentId, owner, retry }) => {
        const id = pendingId ?? snapShotId ?? "";
        // The queue runs the upload; this waits for it, so leaving the thread stops only the wait.
        const queued = Effect.gen(function* () {
          const held = yield* uploads.job(id);
          if (Option.isSome(held)) {
            if (retry === true) yield* uploads.retry(id);
            const job = held.value;
            return job.file instanceof File
              ? job.file
              : new File([job.file], job.name, { type: job.mimeType });
          }
          const file = yield* fitImageForUpload(source, core);
          const type = isProviderSendTurnSupportedImageMimeType(file.type) ? "image" : "file";
          yield* uploads.start({
            id,
            owner,
            environmentId,
            type,
            // The server takes no blank name, so a name of only spaces uploads as the fallback.
            name: file.name.trim() ? file.name : type === "image" ? "pasted-image.png" : "file",
            mimeType: file.type || "application/octet-stream",
            file,
          });
          return file;
        });
        return queued.pipe(
          Effect.flatMap((file) =>
            uploads.await(id).pipe(
              Effect.mapError((error) =>
                resolveMarkedText(errorI18nMessage(error) ?? [error.message], storedMessages),
              ),
              Effect.map((landed): UploadedAttachment => ({
                type: landed.type,
                id: ChatAttachmentId.make(landed.id),
                name: landed.name,
                mimeType: landed.mimeType,
                sizeBytes: landed.sizeBytes,
                environmentId,
              })),
              Effect.flatMap((attachment) =>
                attachment.type !== "image"
                  ? // apps/web compares a re-pasted file's bytes with the one the draft holds.
                    HtmlFiles.readAsBytes(file).pipe(
                      Effect.map((bytes) => imageDedupKey(file, bytes)),
                      Effect.orElseSucceed(() => null),
                      Effect.map((dedupKey) =>
                        ComposerMessage.SucceededUploadFile({
                          attachment,
                          previewUrl: null,
                          ...(snapShotId === undefined ? {} : { snapShotId }),
                          ...(pendingId === undefined ? {} : { pendingId }),
                          ...(dedupKey === null ? {} : { dedupKey }),
                        }),
                      ),
                    )
                  : Effect.all([
                      HtmlFiles.readAsBytes(file).pipe(
                        Effect.map((bytes) => imageDedupKey(file, bytes)),
                        Effect.orElseSucceed(() => null),
                      ),
                      Effect.promise(() => composerImageThumbnail(file)),
                      // apps/web keeps every image's bytes with the draft, so it can upload again.
                      HtmlFiles.readAsDataUrl(file).pipe(Effect.orElseSucceed(() => null)),
                    ]).pipe(
                      Effect.map(([dedupKey, thumbnail, dataUrl]) => {
                        const fullUrl =
                          typeof URL.createObjectURL === "function"
                            ? URL.createObjectURL(file)
                            : undefined;
                        return ComposerMessage.SucceededUploadFile({
                          attachment,
                          previewUrl: thumbnail ?? previewUrl ?? fullUrl ?? null,
                          ...(fullUrl === undefined ? {} : { fullUrl }),
                          ...(snapShotId === undefined ? {} : { snapShotId }),
                          ...(pendingId === undefined ? {} : { pendingId }),
                          ...(dedupKey === null ? {} : { dedupKey }),
                          ...(dataUrl === null ? {} : { dataUrl }),
                        });
                      }),
                    ),
              ),
              // A failed upload stays in the queue for its Retry; only the fit refuses a file.
              Effect.catch((message) =>
                Effect.succeed(
                  ComposerMessage.FailedUploadFile({
                    message,
                    ...(snapShotId === undefined ? {} : { snapShotId }),
                    ...(pendingId === undefined ? {} : { pendingId }),
                  }),
                ),
              ),
            ),
          ),
          Effect.catch((refusal) =>
            Effect.sync(() => {
              // Only a successful upload hands the capture's preview to its attachment.
              if (previewUrl !== undefined && typeof URL.revokeObjectURL === "function") {
                URL.revokeObjectURL(previewUrl);
              }
              return ComposerMessage.FailedUploadFile({
                message: refusal,
                ...(snapShotId === undefined ? {} : { snapShotId }),
                ...(pendingId === undefined ? {} : { pendingId }),
                refused: true,
              });
            }),
          ),
        );
      };
    }),
  );
}

/** The files a failed held send waited for, as the page's queue still holds them. */
class RestoreHeldUploads extends Command.Service<RestoreHeldUploads>()(
  "t3/ComposerRestoreHeldUploads",
  { args: { uploads: Schema.Array(HeldUpload) }, success: ComposerMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      return ({ uploads: held }) =>
        Effect.forEach(held, (entry) =>
          uploads.job(entry.id).pipe(
            Effect.map(
              Option.match({
                onNone: () => [],
                onSome: (job) => [
                  {
                    id: entry.id,
                    replaces: [...entry.replaces],
                    file:
                      job.file instanceof File
                        ? job.file
                        : new File([job.file], job.name, { type: job.mimeType }),
                  },
                ],
              }),
            ),
          ),
        ).pipe(Effect.map((files) => ComposerMessage.RestoredHeldUploads({ files: files.flat() })));
    }),
  );
}

/** The files the page's queue still holds for uploads on the machine a draft left. */
export class ReadMovedUploads extends Command.Service<ReadMovedUploads>()(
  "t3/ComposerReadMovedUploads",
  {
    args: { environmentId: EnvironmentId, attachmentIds: Schema.Array(Schema.String) },
    success: ComposerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      return ({ environmentId, attachmentIds }) =>
        Effect.forEach(attachmentIds, (attachmentId) =>
          uploads.jobOf(attachmentId).pipe(
            Effect.map(
              Option.match({
                onNone: () => [],
                onSome: (job) => [
                  {
                    attachmentId,
                    file:
                      job.file instanceof File
                        ? job.file
                        : new File([job.file], job.name, { type: job.mimeType }),
                  },
                ],
              }),
            ),
          ),
        ).pipe(
          Effect.map((held) =>
            ComposerMessage.ReadMovedUploads({
              environmentId,
              attachmentIds: [...attachmentIds],
              held: held.flat(),
            }),
          ),
        );
    }),
  );
}

/**
 * apps/web's retarget: the draft lets go of uploads on the machine it left without deleting them,
 * as apps/web keeps a previous upload until the draft drops the file.
 */
class ForgetUploads extends Command.Service<ForgetUploads>()("t3/ComposerForgetUploads", {
  args: { attachmentIds: Schema.Array(Schema.String) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      return ({ attachmentIds }) => uploads.claim(attachmentIds);
    }),
  );
}

/** apps/web's releaseDraftAttachment: a removed upload stops, and the server drops it. */
class ReleaseUpload extends Command.Service<ReleaseUpload>()("t3/ComposerReleaseUpload", {
  args: {
    /** A staged tile's id, or an uploaded attachment's server id. */
    id: Schema.String,
    environmentId: EnvironmentId,
    uploaded: Schema.Boolean,
  },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      return ({ id, environmentId, uploaded }) =>
        uploaded ? uploads.discard(environmentId, id) : uploads.release(id);
    }),
  );
}

/** Question files saved unfinished come back from the page's queue while it still uploads them. */
class TakeBackQuestionUploads extends Command.Service<TakeBackQuestionUploads>()(
  "t3/ComposerTakeBackQuestionUploads",
  { args: { ids: Schema.Array(Schema.String) }, success: ComposerMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      return ({ ids }) =>
        Effect.forEach(ids, (id) =>
          Effect.map(
            uploads.job(id),
            Option.match({
              onNone: () => [],
              onSome: (job) => [
                {
                  id,
                  file:
                    job.file instanceof File
                      ? job.file
                      : new File([job.file], job.name, { type: job.mimeType }),
                },
              ],
            }),
          ),
        ).pipe(
          Effect.map((lists) =>
            ComposerMessage.TookBackQuestionUploads({ ids, files: lists.flat() }),
          ),
        );
    }),
  );
}

export class LoadComposerState extends Command.Service<LoadComposerState>()(
  "t3/ComposerLoadState",
  {
    args: { draftKey: Schema.NullOr(Schema.String) },
    success: ComposerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      const registry = yield* AtomRegistry.AtomRegistry;
      return ({ draftKey }) =>
        Effect.gen(function* () {
          const draft = draftKey === null ? Option.none() : yield* api.loadDraft(draftKey);
          const stash = yield* api.listStash;
          // Files still uploading when the composer left come back from the page's queue; an
          // in-app recording a reload interrupted comes back from where its bytes were saved.
          const held = yield* Effect.forEach(
            Option.match(draft, { onNone: () => [], onSome: (saved) => saved.files ?? [] }),
            (marker) =>
              uploads.job(marker.id).pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      marker.dataUrl !== undefined
                        ? Effect.succeed([])
                        : Effect.promise(() => readVoiceRecording(marker)).pipe(
                            Effect.map((file) => (file === null ? [] : [{ id: marker.id, file }])),
                          ),
                    onSome: (job) =>
                      Effect.succeed([
                        {
                          id: marker.id,
                          file:
                            job.file instanceof File
                              ? job.file
                              : new File([job.file], job.name, { type: job.mimeType }),
                        },
                      ]),
                  }),
                ),
              ),
            { concurrency: "unbounded" },
          ).pipe(Effect.map((lists) => lists.flat()));
          // Held sends that failed while the draft was away; the draft takes them back now.
          const away = draftKey === null ? [] : registry.get(HeldSendFailures.family(draftKey));
          // Files dropped on the thread's row while the composer was away; it takes them now.
          const drops = draftKey === null ? [] : registry.get(PendingFileDrops.family(draftKey));
          if (draftKey !== null && drops.length > 0) {
            registry.set(PendingFileDrops.family(draftKey), []);
          }
          // Questions that closed unsent while the composer was away; their answers come back now.
          const returned =
            draftKey === null ? [] : registry.get(ReturnedQuestionAnswers.family(draftKey));
          if (draftKey !== null && returned.length > 0) {
            registry.set(ReturnedQuestionAnswers.family(draftKey), []);
          }
          const followUp = draftKey !== null && registry.get(FollowUpDrafts.family(draftKey));
          return ComposerMessage.CompletedLoadComposerState({
            draft: Option.getOrNull(draft),
            ...(followUp ? { followUp } : {}),
            stash: [...stash],
            ...(held.length === 0 ? {} : { held }),
            ...(away.length === 0 ? {} : { heldFailures: [...away] }),
            ...(drops.length === 0 ? {} : { drops: [...drops] }),
            ...(returned.length === 0 ? {} : { returned: [...returned] }),
          });
        });
    }),
  );
}

class PersistDraft extends Command.Service<PersistDraft>()("t3/ComposerPersistDraft", {
  args: { key: Schema.String, draft: StoredDraft },
  success: ComposerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ key, draft }) =>
        api
          .persistDraft(key, draft)
          .pipe(
            Effect.map(({ unsaved, saved, warn }) =>
              ComposerMessage.SavedDraft({ unsaved: [...unsaved], saved, warn }),
            ),
          );
    }),
  );
}

/** apps/web keeps a staged image's prepared bytes in the draft, so a reload sends it again. */
class ReadDraftImage extends Command.Service<ReadDraftImage>()("t3/ComposerReadDraftImage", {
  args: { id: Schema.String, file: Schema.instanceOf(File) },
  success: Schema.Union([ComposerMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ id, file }) =>
        fitImageForUpload(file, core).pipe(
          Effect.flatMap((fitted) => HtmlFiles.readAsDataUrl(fitted)),
          Effect.map((dataUrl) => ComposerMessage.ReadDraftImage({ id, dataUrl })),
          // An unreadable image is refused by its upload; the draft just keeps no bytes for it.
          Effect.orElseSucceed(() => Component.noop),
        );
    }),
  );
}

class SaveStash extends Command.Service<SaveStash>()("t3/ComposerSaveStash", {
  args: {
    draft: StoredDraft,
    context: Schema.optional(DraftContext),
    secretEnvironmentId: Schema.optional(EnvironmentId),
  },
  success: ComposerMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ draft, context, secretEnvironmentId }) =>
        api
          .saveStash({
            ...draft,
            ...(context === undefined ? {} : { context }),
            ...(secretEnvironmentId === undefined ? {} : { secretEnvironmentId }),
          })
          .pipe(Effect.map((entries) => ComposerMessage.StoredStash({ entries: [...entries] })));
    }),
  );
}

class RemoveStash extends Command.Service<RemoveStash>()("t3/ComposerRemoveStash", {
  args: { id: Schema.String },
  success: ComposerMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ id }) =>
        api
          .removeStash(id)
          .pipe(Effect.map((entries) => ComposerMessage.StoredStash({ entries: [...entries] })));
    }),
  );
}

/** The draft's image thumbnails, which a failed send puts back with its attachments. */
const DraftPreviews = Schema.Record(Schema.String, Schema.String);

export class SendPrompt extends Command.Service<SendPrompt>()("t3/ComposerSendPrompt", {
  args: {
    input: SendPromptInput,
    previews: Schema.optional(DraftPreviews),
    /** A send queued behind the running turn shows as "Saving" in this thread key's queue. */
    queuedKey: Schema.optional(Schema.String),
    /** A send that starts or steers the thread directly, in flight under this thread key. */
    directKey: Schema.optional(Schema.String),
    /**
     * Files still uploading, which the send waits for in the page's queue, as apps/web's held
     * send: the draft clears now, and a failure comes back to draft `owner`.
     */
    waitFor: Schema.optional(Schema.Array(HeldUpload)),
    owner: Schema.optional(Schema.String),
    /** The pictures and videos a held send shows in the timeline until its uploads land. */
    heldPreviews: Schema.optional(Schema.Array(HeldPreview)),
    /** A held send's draft, which a reload before it lands finds saved, as apps/web's. */
    keepSaved: Schema.optional(Schema.Struct({ key: Schema.String, draft: StoredDraft })),
    /**
     * apps/web's sendStandaloneCommand: the message shows as sent in thread key `queuedKey` until
     * the server answers, and a failure is the thread's (`failureMessage`), not the draft's.
     */
    standalone: Schema.optional(
      Schema.Struct({ failureMessage: Schema.String, locale: Schema.String }),
    ),
    /** A sent `/reload-skills` rescans this folder, so the composer's skill list is current. */
    reloadSkillsCwd: Schema.optional(Schema.String),
  },
  success: Schema.Union([ComposerMessage, Component.Noop]),
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      return Effect.fn("SendPrompt")(function* ({
        input,
        previews,
        queuedKey,
        directKey,
        waitFor,
        owner,
        heldPreviews,
        keepSaved,
        standalone,
        reloadSkillsCwd,
      }) {
        const reloadSkills =
          reloadSkillsCwd === undefined
            ? Effect.void
            : Effect.forkDetach(
                api.refreshWorkspace({
                  instanceId: input.provider,
                  cwd: reloadSkillsCwd,
                  fresh: true,
                }),
              );
        if (standalone !== undefined) {
          const rows = PendingQueuedSends.family(queuedKey ?? "");
          const entry = {
            ...pendingQueuedSendOf(yield* nextId("command"), input.text, []),
            held: true,
            previews: [],
          };
          registry.update(rows, (list) => [...list, entry]);
          return yield* api.sendPrompt(input).pipe(
            Effect.tap(() => reloadSkills),
            Effect.match({
              onSuccess: (): ComposerMessage | Component.Noop => Component.noop,
              onFailure: (error) =>
                ComposerMessage.FailedSendCommand({
                  message:
                    ("cause" in error
                      ? thrownErrorMessage(error.cause, messagesFor(standalone.locale))
                      : null) ?? standalone.failureMessage,
                }),
            }),
            Effect.ensuring(
              Effect.sync(() =>
                registry.update(rows, (list) => list.filter((pending) => pending.id !== entry.id)),
              ),
            ),
          );
        }
        if (
          waitFor !== undefined &&
          waitFor.length > 0 &&
          owner !== undefined &&
          queuedKey !== undefined
        ) {
          // Its row shows "Saving" until the uploads land and the server answers.
          const rows = PendingQueuedSends.family(queuedKey);
          const id = yield* nextId("held");
          registry.update(rows, (list) => [
            ...list,
            {
              ...pendingQueuedSendOf(id, input.text, input.attachments),
              // A send behind a running turn stays a queued row; any other shows as sent.
              ...(input.dispatchMode === "queue"
                ? {}
                : { held: true, previews: [...(heldPreviews ?? [])] }),
            },
          ]);
          yield* api.sendWhenUploaded(
            input,
            waitFor,
            (failure) =>
              Effect.sync(() => {
                registry.update(rows, (list) => list.filter((pending) => pending.id !== id));
                if (failure === null) return;
                registry.update(HeldSendFailures.family(owner), (list) => [
                  ...list,
                  {
                    id,
                    message: failure,
                    text: input.text,
                    attachments: [...input.attachments],
                    previews: previews ?? {},
                    waiting: [...waitFor],
                  },
                ]);
              }),
            keepSaved,
          );
          return Component.noop;
        }
        const sendingKey = queuedKey ?? directKey;
        const send = (
          sendingKey === undefined
            ? api.sendPrompt(input)
            : api.keepSending(sendingKey, api.sendPrompt(input))
        ).pipe(
          Effect.tap(() => reloadSkills),
          Effect.match({
            onSuccess: (): ComposerMessage | Component.Noop => Component.noop,
            onFailure: (error) =>
              ComposerMessage.FailedSend({
                message: ComposerApi.composerErrorText(error),
                text: input.text,
                attachments: [...input.attachments],
                previews: previews ?? {},
              }),
          }),
        );
        if (queuedKey === undefined) {
          if (directKey === undefined) return yield* send;
          const inFlight = DirectSendsInFlight.family(directKey);
          return yield* Effect.acquireUseRelease(
            Effect.tap(nextId("direct"), (id) =>
              Effect.sync(() => registry.update(inFlight, (list) => [...list, id])),
            ),
            () => send,
            (id) =>
              Effect.sync(() =>
                registry.update(inFlight, (list) => list.filter((it) => it !== id)),
              ),
          );
        }
        const atom = PendingQueuedSends.family(queuedKey);
        // The server's answer ends the row, and a failure rolls it back with the draft restored.
        return yield* Effect.acquireUseRelease(
          Effect.map(nextId("queued"), (id) => {
            const entry = pendingQueuedSendOf(id, input.text, input.attachments);
            registry.update(atom, (list) => [...list, entry]);
            return entry;
          }),
          () => send,
          (entry) =>
            Effect.sync(() =>
              registry.update(atom, (list) => list.filter((pending) => pending.id !== entry.id)),
            ),
        );
      });
    }),
  );
}

/** apps/web's sendAppMessage: an MCP app's message, queued after the active turn. */
class SendQueuedMessage extends Command.Service<SendQueuedMessage>()(
  "t3/ComposerSendQueuedMessage",
  {
    args: { input: SendPromptInput },
    success: Schema.Union([ComposerMessage, Component.Noop]),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ input }) =>
        api.sendPrompt(input).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ComposerMessage.FailedSendQueued({ message: ComposerApi.composerErrorText(error) }),
          }),
        );
    }),
  );
}

/** `/side`: forks a side chat, sends the question there when there is one, and opens it. */
export class StartSideChat extends Command.Service<StartSideChat>()("t3/ComposerStartSideChat", {
  args: {
    input: SendPromptInput,
    runtimeMode: Schema.NullOr(RuntimeModeValue),
    previews: Schema.optional(DraftPreviews),
    /** The UI's language, for the side chat's title seed. */
    locale: Schema.optional(Schema.String),
    /** The question's answer the `/side` was typed in, which the thread's draft never held. */
    answer: Schema.optional(SideChatAnswer),
  },
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      // The side chat takes this composer's permission mode, and its message this model.
      return ({ input, runtimeMode, previews, locale, answer }) => {
        const m = messagesFor(locale);
        const draft = {
          text: `/side ${input.text}`.trim(),
          attachments: [...input.attachments],
          previews: previews ?? {},
          ...(answer === undefined ? {} : { answer }),
        };
        const started: Effect.Effect<ComposerApi.SideChatStart, ComposerApi.ComposerError> =
          input.text.length > 0 || input.attachments.length > 0
            ? api.sendSideChat(
                {
                  ...input,
                  titleSeed: deriveThreadTitleSeed(
                    { text: input.text, attachments: input.attachments },
                    m,
                  ),
                },
                runtimeMode,
              )
            : api
                .forkSideChat(input.threadId, runtimeMode)
                .pipe(Effect.map((threadId) => ({ _tag: "Started" as const, threadId })));
        return started.pipe(
          Effect.match({
            onSuccess: (start) =>
              start._tag === "Started"
                ? ComposerMessage.SucceededStartSideChat({
                    threadId: start.threadId,
                    ...(answer === undefined ? {} : { answer }),
                  })
                : ComposerMessage.UnconfirmedSideChat({
                    attempt: start.attempt,
                    warning: [m(SIDE_CHAT_UNCONFIRMED), m(FORGET_SIDE_CHAT_WARNING), start.detail]
                      .filter(Boolean)
                      .join("\n\n"),
                    ...draft,
                  }),
            onFailure: (error) =>
              ComposerMessage.FailedSend({
                message: ComposerApi.composerErrorText(error),
                ...draft,
              }),
          }),
        );
      };
    }),
  );
}

/** apps/web's useSideChat: asks whether to forget a side chat message that went unanswered. */
class AskForgetSideChatAttempt extends Command.Service<AskForgetSideChatAttempt>()(
  "t3/ComposerAskForgetSideChatAttempt",
  {
    args: {
      attempt: SideChatAttempt,
      warning: Schema.String,
      locale: Schema.optional(Schema.String),
    },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const confirmations = yield* Confirmations;
      return ({ attempt, warning, locale }) =>
        confirmations
          .ask({
            title: messagesFor(locale)(FORGET_SIDE_CHAT_ATTEMPT),
            description: warning,
            destructive: true,
          })
          .pipe(
            Effect.flatMap((forget) => (forget ? api.forgetSideChatAttempt(attempt) : Effect.void)),
            Effect.as(Component.noop),
          );
    }),
  );
}

/** The client settings as saved now, so a change made from them never undoes an earlier one. */
const currentClientSettings = (core: SettingsCoreApi.SettingsCoreApi["Service"]) =>
  core.clientSettings.pipe(Stream.take(1), Stream.runHead);

export class ToggleFavorite extends Command.Service<ToggleFavorite>()("t3/ComposerToggleFavorite", {
  args: { provider: ProviderInstanceId, model: Schema.String },
  success: Component.Noop,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ provider, model }) =>
        Effect.gen(function* () {
          const current = Option.match(yield* currentClientSettings(core), {
            onNone: () => [],
            onSome: (settings) => settings.favorites,
          });
          const has = current.some((fav) => fav.provider === provider && fav.model === model);
          const favorites = has
            ? current.filter((fav) => fav.provider !== provider || fav.model !== model)
            : [...current, { provider, model }];
          yield* core.updateClientSettings({
            favorites: favorites.map((fav) => ({ provider: fav.provider, model: fav.model })),
          });
          return Component.noop;
        });
    }),
  );
}

class StartVoice extends Command.Service<StartVoice>()("t3/ComposerStartVoice", {
  args: {},
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        startDictation(api, core).pipe(
          Effect.match({
            onSuccess: (started) => {
              switch (started._tag) {
                case "Recording":
                  return ComposerMessage.StartedVoice();
                case "NeedsModel":
                  return ComposerMessage.NeededVoiceModel(started);
                case "Unavailable":
                  return ComposerMessage.UnavailableVoice({ reason: started.reason });
                case "NeedsDestination":
                  return ComposerMessage.NeededVoiceDestination();
                case "Off":
                  return ComposerMessage.FoundVoiceOff();
              }
            },
            onFailure: (error) => ComposerMessage.FailedVoice({ error: voiceErrorOf(error) }),
          }),
        );
    }),
  );
}

/** apps/web's raw audio recording: the microphone only, for a model that hears audio. */
class StartRawVoice extends Command.Service<StartRawVoice>()("t3/ComposerStartRawVoice", {
  args: {},
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        startRawRecording(api, core).pipe(
          Effect.match({
            onSuccess: () => ComposerMessage.StartedVoice(),
            onFailure: (error) => ComposerMessage.FailedVoice({ error: voiceErrorOf(error) }),
          }),
        );
    }),
  );
}

/**
 * Ends a raw recording as the WAV it attaches, instead of transcribing it. A composer that leaves
 * while the recording is read hands it to its own draft, as apps/web's attachStoredAudio.
 */
class StopRawVoice extends Command.Service<StopRawVoice>()("t3/ComposerStopRawVoice", {
  args: { key: Schema.NullOr(Schema.String), environmentId: EnvironmentId },
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const owners = yield* VoiceOwners;
      const uploads = yield* AttachmentUploads.AttachmentUploads;
      return ({ key, environmentId }) =>
        Effect.gen(function* () {
          const read = yield* Effect.forkDetach(
            Effect.gen(function* () {
              const pcm = yield* api.voice.stopRecording;
              if (pcm === null) return null;
              const file = recordingFile(pcm, yield* Clock.currentTimeMillis);
              yield* Effect.sync(() => saveVoiceRecording(file));
              return file;
            }),
          );
          const file = yield* Fiber.join(read).pipe(
            Effect.onInterrupt(() =>
              Fiber.join(read).pipe(
                Effect.flatMap((left) =>
                  left === null || key === null
                    ? Effect.void
                    : attachRecordingToDraft(owners, api, uploads, key, environmentId, left),
                ),
                Effect.ignore,
                // Started here, not on the leaving composer's dispatcher, which may never run it.
                Effect.forkDetach({ startImmediately: true }),
              ),
            ),
          );
          return file === null
            ? ComposerMessage.FoundVoiceOff()
            : ComposerMessage.SucceededRawVoice({ file });
        });
    }),
  );
}

/** apps/web's first-use hint marks raw audio as declined, so the hint shows once. */
class DeclineRawAudio extends Command.Service<DeclineRawAudio>()("t3/ComposerDeclineRawAudio", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsCoreApi.SettingsCoreApi,
      (core) => () =>
        core.updateDevicePreferences({ voiceRawAudio: false }).pipe(Effect.as(Component.noop)),
    ),
  );
}

/**
 * A dictation's transcription or cleanup for the draft `key`, run apart from this composer so it
 * still lands when the composer leaves first, as apps/web's session outlives its editor.
 */
const transcribeFor = <E extends ComposerApi.VoiceCaptureError | AppleSpeechError>(
  key: string | null,
  stage: VoiceJobStage,
  work: Effect.Effect<string, E>,
) =>
  key === null
    ? work
    : Effect.flatMap(VoiceOwners, (owners) => owners.transcribe(key, stage, work));

/**
 * The message that carries a finished job's text, or a failed cleanup's original transcript, into
 * the composer, settling the job of `key` in the same step. The runtime hands a command's message to `update` as the command ends, so no step
 * remains in which the composer could take the text in, leave, and the indicator add it again. A
 * transcript that goes on to cleanup stays the job until the cleanup replaces it.
 */
export const takeInVoiceText = Effect.fn("Composer.takeInVoiceText")(function* (
  key: string | null,
  message: ComposerMessage,
) {
  if (key === null) return message;
  if (message._tag === "SucceededStopVoice" && message.cleanUp) return message;
  yield* (yield* VoiceOwners).settle(key);
  return message;
});

const stopVoiceMessage = (
  key: string | null,
  core: SettingsCoreApi.SettingsCoreApi["Service"],
  text: string,
) =>
  Effect.flatMap(cleansUp(core, text), (cleanUp) =>
    takeInVoiceText(key, ComposerMessage.SucceededStopVoice({ text, cleanUp })),
  );

/** Transcribes the recording a failed transcription kept, as finishing it did. */
class RetryVoice extends Command.Service<RetryVoice>()("t3/ComposerRetryVoice", {
  args: { key: Schema.NullOr(Schema.String), recording: Schema.String },
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ key, recording }) =>
        transcribeFor(key, "transcription", retryDictation(api, core, recording)).pipe(
          Effect.flatMap((text) => stopVoiceMessage(key, core, text)),
          Effect.catch((error) =>
            Effect.succeed(ComposerMessage.FailedVoice({ error: voiceErrorOf(error) })),
          ),
        );
    }),
  );
}

class StopVoice extends Command.Service<StopVoice>()("t3/ComposerStopVoice", {
  args: { key: Schema.NullOr(Schema.String) },
  success: ComposerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ key }) =>
        transcribeFor(key, "transcription", finishDictation(api, core)).pipe(
          Effect.flatMap((text) => stopVoiceMessage(key, core, text)),
          Effect.catch((error) =>
            Effect.succeed(ComposerMessage.FailedVoice({ error: voiceErrorOf(error) })),
          ),
        );
    }),
  );
}

/** Cancel: drops the recording, or abandons its transcription. */
class CancelVoice extends Command.Service<CancelVoice>()("t3/ComposerCancelVoice", {
  args: { key: Schema.NullOr(Schema.String) },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const owners = yield* VoiceOwners;
      return ({ key }) =>
        Effect.andThen(key === null ? Effect.void : owners.dropJob(key), api.voice.cancel).pipe(
          Effect.as(Component.noop),
        );
    }),
  );
}

/** The composer took in its dictation's text, so leaving now hands nothing on. */
class SettleVoiceJob extends Command.Service<SettleVoiceJob>()("t3/ComposerSettleVoiceJob", {
  args: { key: Schema.String },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      VoiceOwners,
      (owners) =>
        ({ key }) =>
          Effect.as(owners.settle(key), Component.noop),
    ),
  );
}

const settleVoiceJob = (props: ComposerProps) => {
  const key = storageKeyOf(props);
  return key === null ? [] : [SettleVoiceJob.make({ key })];
};

/** Skip: the cleanup under way is no longer wanted. */
class DropVoiceJob extends Command.Service<DropVoiceJob>()("t3/ComposerDropVoiceJob", {
  args: { key: Schema.String },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      VoiceOwners,
      (owners) =>
        ({ key }) =>
          Effect.as(owners.dropJob(key), Component.noop),
    ),
  );
}

class CleanUpVoice extends Command.Service<CleanUpVoice>()("t3/ComposerCleanUpVoice", {
  args: {
    key: Schema.NullOr(Schema.String),
    transcript: Schema.String,
    draft: Schema.String,
    start: Schema.Number,
    end: Schema.Number,
  },
  success: ComposerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ key, transcript, draft, start, end }) =>
        transcribeFor(
          key,
          "cleanup",
          cleanUpTranscript(api, core, transcript, { text: draft, selection: { start, end } }),
        ).pipe(
          Effect.matchEffect({
            onSuccess: (text) =>
              takeInVoiceText(key, ComposerMessage.SucceededCleanUpVoice({ text })),
            onFailure: () => takeInVoiceText(key, ComposerMessage.FailedCleanUpVoice()),
          }),
        );
    }),
  );
}

const toSetupModel = (model: EnvironmentSpeechModel, recommended: boolean): VoiceSetupModel => ({
  id: model.id,
  name: model.name,
  size: model.size,
  downloaded: model.downloaded ?? null,
  verifying: model.state === "verifying",
  recommended,
});

/** apps/web's loadSetupCatalog: the model first-run setup offers for the user's language. */
class LoadVoiceSetup extends Command.Service<LoadVoiceSetup>()("t3/ComposerLoadVoiceSetup", {
  args: { modelId: Schema.String, benchmarkTier: SpeechBenchmarkTier },
  success: ComposerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ modelId, benchmarkTier }) =>
        Effect.gen(function* () {
          const environmentId = yield* localVoiceEnvironment(core);
          const catalog =
            environmentId === null
              ? Option.none()
              : yield* Effect.option(api.voice.models(environmentId, true));
          const settings = yield* Stream.runHead(core.clientSettings);
          const choice = chooseSetupSpeechModel(
            Option.match(catalog, { onNone: () => [], onSome: ({ models }) => models }),
            {
              selectedModelId: modelId,
              intent: Option.match(settings, {
                onNone: () => "auto",
                onSome: (value) => value.speechLanguage,
              }),
              preferred: preferredSpeechLanguages(),
              benchmarkTier,
            },
          );
          return ComposerMessage.LoadedVoiceSetup({
            model: choice ? toSetupModel(choice.model, choice.recommended) : null,
            language: choice?.language ?? null,
            catalogFailed: Option.isNone(catalog),
          });
        });
    }),
  );
}

/** apps/web's downloadSetupModel: download, select it when needed, then confirm it is ready. */
class DownloadVoiceModel extends Command.Service<DownloadVoiceModel>()(
  "t3/ComposerDownloadVoiceModel",
  { args: { modelId: Schema.String }, success: ComposerMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const done = (ready: boolean, error: string | null) =>
        ComposerMessage.CompletedVoiceModelDownload({ ready, error });
      return ({ modelId }) =>
        Effect.gen(function* () {
          // The model goes to the environment the device transcribes on, as apps/web's setup.
          const environmentId = yield* localVoiceEnvironment(core);
          if (environmentId === null) {
            return done(false, msg("The model is not ready. Try downloading it again."));
          }
          const downloaded = yield* api.voice.downloadModel(environmentId, modelId);
          const outcome = getSpeechModelDownloadOutcome(downloaded, modelId);
          if (outcome === "needs-selection") {
            const selected = yield* Effect.result(api.voice.selectModel(environmentId, modelId));
            if (selected._tag === "Failure") {
              return done(
                false,
                msg("The model downloaded, but this environment could not select it. Try again."),
              );
            }
          }
          const status = yield* api.voice.status(environmentId);
          const ready =
            outcome !== "incomplete" &&
            status?.supported === true &&
            status.modelId === modelId &&
            status.state !== "missing-model";
          return done(
            ready,
            ready ? null : msg("The model is not ready. Try downloading it again."),
          );
        }).pipe(Effect.catch((error) => Effect.succeed(done(false, error.message))));
    }),
  );
}

class CancelVoiceModelDownload extends Command.Service<CancelVoiceModelDownload>()(
  "t3/ComposerCancelVoiceModelDownload",
  { args: { modelId: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ modelId }) =>
        localVoiceEnvironment(core).pipe(
          Effect.flatMap((environmentId) =>
            environmentId === null
              ? Effect.void
              : api.voice.cancelModelDownload(environmentId, modelId),
          ),
          Effect.ignore,
          Effect.as(Component.noop),
        );
    }),
  );
}

class ListVoiceMicrophones extends Command.Service<ListVoiceMicrophones>()(
  "t3/ComposerListVoiceMicrophones",
  { args: {}, success: ComposerMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        core.listMicrophones.pipe(
          Effect.map((microphones) =>
            ComposerMessage.ReceivedVoiceMicrophones({ microphones: [...microphones] }),
          ),
        );
    }),
  );
}

class PreferMicrophone extends Command.Service<PreferMicrophone>()("t3/ComposerPreferMicrophone", {
  args: { entry: VoiceMicrophoneEntry },
  success: Component.Noop,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ entry }) =>
        Effect.gen(function* () {
          const current = yield* currentClientSettings(core);
          const order = preferMicrophone(
            Option.match(current, { onNone: () => [], onSome: microphoneOrder }),
            entry,
          );
          yield* core.updateClientSettings({ voiceMicrophones: order });
          return Component.noop;
        });
    }),
  );
}

class RetryConnection extends Command.Service<RetryConnection>()("t3/ComposerRetryConnection", {
  args: { environmentId: EnvironmentId },
  success: Component.Noop,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ environmentId }) =>
        api.retryConnection(environmentId).pipe(Effect.as(Component.noop));
    }),
  );
}

/** Codex `/feedback`'s first step: a thread with no provider session has nothing to report on. */
class CheckCodexFeedback extends Command.Service<CheckCodexFeedback>()(
  "t3/ComposerCheckCodexFeedback",
  {
    args: { threadId: ThreadId, command: Schema.String, reason: Schema.optional(Schema.String) },
    success: ComposerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ threadId, command, reason }) =>
        api.providerThreadStarted(threadId).pipe(
          Effect.map((started) =>
            ComposerMessage.CheckedCodexFeedback({
              started,
              command,
              ...(reason === undefined ? {} : { reason }),
            }),
          ),
        );
    }),
  );
}

/**
 * apps/web's submitCodexFeedback: the submission shows as uploading, then sent or failed. It
 * writes the thread's shared submissions itself, so a composer that unmounts meanwhile loses none.
 */
export class UploadCodexFeedback extends Command.Service<UploadCodexFeedback>()(
  "t3/ComposerUploadCodexFeedback",
  {
    args: {
      key: Schema.String,
      threadId: ThreadId,
      command: Schema.String,
      reason: Schema.optional(Schema.String),
    },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      return Effect.fn("UploadCodexFeedback")(function* ({ key, threadId, command, reason }) {
        const submission = {
          id: yield* nextMessageId,
          command,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        };
        const write = (next: Parameters<typeof upsertSubmission>[1]) =>
          Effect.sync(() =>
            registry.update(CodexFeedbackSubmissions.family(key), (list) =>
              upsertSubmission(list, next),
            ),
          );
        yield* write({ ...submission, status: "uploading" });
        yield* api.uploadFeedback({ threadId, ...(reason === undefined ? {} : { reason }) }).pipe(
          Effect.matchEffect({
            onSuccess: (feedbackId) => write({ ...submission, status: "sent", feedbackId }),
            onFailure: (error) =>
              write({
                ...submission,
                status: "failed",
                errorMessage:
                  (error._tag === "ComposerRequestError" && error.cause instanceof Error
                    ? thrownErrorMessage(error.cause)
                    : null) ?? error.message,
              }),
          }),
          Effect.onInterrupt(() => write({ ...submission, status: "interrupted" })),
        );
        return Component.noop;
      });
    }),
  );
}

/** apps/web's "Copy ID" on a sent feedback notice. */
class CopyFeedbackId extends Command.Service<CopyFeedbackId>()("t3/ComposerCopyFeedbackId", {
  args: { feedbackId: Schema.String },
  success: Schema.Union([ComposerMessage, Component.Noop]),
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ feedbackId }) =>
      Effect.tryPromise({
        try: () => focusedClipboard().writeText(feedbackId),
        catch: (cause) => (cause instanceof Error ? cause.message : null),
      }).pipe(
        Effect.match({
          onSuccess: () => Component.noop,
          onFailure: (message) => ComposerMessage.FailedCopyFeedbackId({ message: message ?? "" }),
        }),
      ),
    ),
  );
}

const RecoveryAction = Schema.Literals(["resume", "snooze"]);

class UpdateLimitRecovery extends Command.Service<UpdateLimitRecovery>()(
  "t3/ComposerUpdateLimitRecovery",
  {
    args: {
      threadId: ThreadId,
      action: RecoveryAction,
      limitRecovery: OrchestrationV2LimitRecoveryUpdate,
    },
    success: ComposerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ threadId, action, limitRecovery }) =>
        api.updateLimitRecovery({ threadId, limitRecovery }).pipe(
          Effect.match({
            onSuccess: () => ComposerMessage.CompletedRecoveryAction(),
            onFailure: (error) =>
              ComposerMessage.FailedRecoveryAction({
                action,
                message: ComposerApi.composerErrorText(error),
              }),
          }),
        );
    }),
  );
}

class RefreshProviderStatus extends Command.Service<RefreshProviderStatus>()(
  "t3/ComposerRefreshProviderStatus",
  { args: { instanceId: ProviderInstanceId }, success: ComposerMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ instanceId }) =>
        api
          .refreshProviderStatus(instanceId)
          .pipe(Effect.as(ComposerMessage.CompletedRefreshProviderStatus()));
    }),
  );
}

class RunProjectCloneAction extends Command.Service<RunProjectCloneAction>()(
  "t3/ComposerProjectCloneAction",
  {
    args: {
      environmentId: EnvironmentId,
      projectId: ProjectId,
      action: Schema.Literals(["cancel", "retry", "remove"]),
    },
    success: Schema.Union([ComposerMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const owners = yield* VoiceOwners;
      return ({ environmentId, projectId, action }) =>
        api.projectCloneAction({ projectId, action }).pipe(
          // apps/web's useRemoveClonedProject: the project's drafts that held nothing go with it.
          Effect.flatMap((): Effect.Effect<ComposerMessage | Component.Noop> =>
            action === "remove"
              ? Effect.map(
                  clearEmptyProjectDraftSessions({ environmentId, projectId }).pipe(
                    Effect.provideService(ComposerApi.ComposerApi, api),
                    Effect.provideService(VoiceOwners, owners),
                  ),
                  (draftIds) => ComposerMessage.RemovedClonedProject({ draftIds }),
                )
              : Effect.succeed(Component.noop),
          ),
          Effect.match({
            onSuccess: (message) => message,
            onFailure: (error) =>
              ComposerMessage.FailedProjectCloneAction({
                action,
                message: ComposerApi.composerErrorText(error),
              }),
          }),
        );
    }),
  );
}

export class DisconnectServer extends Command.Service<DisconnectServer>()(
  "t3/ComposerDisconnectServer",
  {
    args: { environmentId: EnvironmentId },
    success: ComposerMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const router = yield* Router.Router;
      const pathname = () => router.location().url.split(/[?#]/)[0];
      return ({ environmentId }) =>
        Effect.suspend(() => {
          const from = pathname();
          return api.disconnect(environmentId).pipe(
            Effect.match({
              onSuccess: () =>
                ComposerMessage.SucceededDisconnectServer({ stayed: pathname() === from }),
              onFailure: (error) =>
                ComposerMessage.FailedDisconnectServer({ message: error.message }),
            }),
          );
        });
    }),
  );
}

/** The message that acts on a parent's pending ask. */
const requestMessage = (seq: number, ask: ComposerAsk): ComposerMessage =>
  ComposerAsk.match(ask, {
    Insert: ({ text, thread, attachments, restore, context, replyTo }) =>
      ComposerMessage.ReceivedInsert({
        seq,
        text,
        ...(thread ? { thread } : {}),
        ...(attachments ? { attachments } : {}),
        ...(restore ? { restore: [...restore] } : {}),
        ...(context ? { context } : {}),
        ...(replyTo ? { replyTo } : {}),
      }),
    Replace: ({ id, text, attachments, previews, annotations, threadMentions, replyTo }) =>
      ComposerMessage.ReceivedReplaceRequest({
        seq,
        id,
        text,
        attachments: attachments === undefined ? null : [...attachments],
        previews: previews ?? {},
        ...(annotations ? { annotations } : {}),
        ...(threadMentions ? { threadMentions } : {}),
        ...(replyTo ? { replyTo } : {}),
      }),
    CheckRoom: ({ count }) => ComposerMessage.ReceivedRoomCheck({ seq, count }),
    Focus: () => ComposerMessage.ReceivedFocusRequest({ seq }),
    ConsumeFork: (fork) => ComposerMessage.ReceivedConsumeForkRequest({ seq, ...fork }),
    Stop: () => ComposerMessage.ReceivedStopRequest({ seq }),
    UseArtifactTemplate: ({ template }) =>
      ComposerMessage.ReceivedArtifactTemplateRequest({ seq, template }),
    Attach: ({ files }) => ComposerMessage.ReceivedAttachRequest({ seq, files: [...files] }),
    PasteAtEnd: ({ text, asText }) => ComposerMessage.ReceivedPasteRequest({ seq, text, asText }),
    SendQueued: ({ text }) => ComposerMessage.ReceivedSendQueuedRequest({ seq, text }),
    SendCommand: ({ text, failureMessage }) =>
      ComposerMessage.ReceivedSendCommandRequest({ seq, text, failureMessage }),
    CancelReplacement: () => ComposerMessage.ReceivedCancelReplacementRequest({ seq }),
    PlacePrompt: ({ text, hiddenCharacters, replace }) =>
      ComposerMessage.ReceivedPlacePromptRequest({
        seq,
        text,
        hiddenCharacters,
        replace: replace === true,
      }),
    LinkedPromptFailed: ({ message }) =>
      ComposerMessage.ReceivedLinkedPromptFailure({ seq, message }),
    ReplyTo: ({ citation, itemId, subagents }) =>
      ComposerMessage.ReceivedReplyRequest({
        seq,
        response: responseContextRecord({ citation, itemId, subagents }),
      }),
  });

// Nothing reads whether the prompt was rendered, so these send no message.
const silent = () => Component.noop;

/** Focuses the prompt; its mount puts the caret at the cursor the Model gave it. */
const focusPrompt = () => HtmlCommand.focus(PromptRef, silent);

const pickFiles = () =>
  HtmlFiles.pick(({ files }) => ComposerMessage.ChoseFiles({ files: [...files] }), {
    multiple: true,
  });

/** What the prompt editor reports, as the composer's message. */
const promptEditorMessage = (event: PromptEditorEvent): ComposerMessage => {
  switch (event._tag) {
    case "Edited":
      return ComposerMessage.EditedPrompt({
        seq: event.seq,
        value: event.value,
        cursor: event.cursor,
        textChanged: event.textChanged,
        ...(event.selectionEnd !== undefined && event.selectionEnd > event.cursor
          ? { selectionEnd: event.selectionEnd }
          : {}),
        ...(event.selectsAll === true ? { selectsAll: true } : {}),
      });
    case "PastedFiles":
      // A pasted folder becomes an `@path` mention, as a dropped one does.
      return ComposerMessage.DroppedFiles({
        files: [...event.files],
        ...(event.selection === undefined ? {} : { selection: event.selection }),
      });
    case "PastedLongText":
      return ComposerMessage.PastedLongText({ text: event.text, selection: event.selection });
    case "PastedTooLarge":
      return ComposerMessage.PastedTooLarge({ reason: event.reason });
    case "PastedUnreadyImage":
      return ComposerMessage.PastedUnreadyImage();
    case "PastedSecrets":
      return ComposerMessage.PastedSecrets({ keys: [...event.keys] });
    case "PastedContext":
      return ComposerMessage.PastedContext({
        text: event.text,
        context: event.context,
        selection: event.selection,
      });
    case "PressedCitationComment":
      return ComposerMessage.PressedCitationComment({ start: event.start });
    case "PressedCitationSource":
      return ComposerMessage.PressedCitationSource({ path: event.path });
    case "PressedMention":
      return ComposerMessage.PressedMention({ path: event.path });
    case "PressedAttachment":
      return ComposerMessage.PressedAttachmentChip({ contextId: event.contextId });
    case "RequestedVoiceSource":
      return ComposerMessage.RequestedVoiceChipSource({ contextId: event.contextId });
    case "PressedContextDetails":
      return ComposerMessage.PressedContextDetails({
        contextId: event.contextId,
        anchorId: event.anchorId,
      });
    case "PressedPullRequest":
      return ComposerMessage.PressedPullRequestChip({ url: event.url });
    case "HoveredPullRequest":
      return ComposerMessage.HoveredPullRequestChip({
        contextId: event.contextId,
        anchorId: event.anchorId,
      });
    case "LeftPullRequest":
      return ComposerMessage.LeftPullRequestChip();
    case "HoveredThread":
      return ComposerMessage.HoveredThreadChip({
        contextId: event.contextId,
        anchorId: event.anchorId,
      });
    case "LeftThread":
      return ComposerMessage.LeftThreadChip();
    case "AnchoredCitation":
      return ComposerMessage.AnchoredCitation({ start: event.start });
    case "PressedCodeLanguage":
      return ComposerMessage.PressedCodeLanguage({
        anchorId: event.anchorId,
        language: event.language,
      });
    case "SubmitRequested":
      return ComposerMessage.ReceivedPromptToSend({
        seq: event.seq,
        value: event.value,
        cursor: event.cursor,
      });
    case "Left":
      return ComposerMessage.LeftPrompt();
  }
};

/** The draft's images in the lightbox; a composer outside the app shell has none to open. */
const ShowComposerLightbox = Command.make(
  "t3/ComposerShowLightbox",
  { args: LightboxGallery.fields },
  (gallery) =>
    Effect.serviceOption(ImageLightbox).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (lightbox) => lightbox.show(gallery),
        }),
      ),
      Effect.as(Component.noop),
    ),
);

const RevokePreview = Command.make(
  "t3/ComposerRevokePreview",
  { args: { url: Schema.String } },
  ({ url }) =>
    Effect.sync(() => {
      if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
      return Component.noop;
    }),
);

/** apps/web's SnapShotAttachmentFrame: the tile a desktop capture flies into. */
const LandSnapShot = Mount.make(
  "t3/ComposerLandSnapShot",
  { args: { id: Schema.String } },
  (node: HTMLElement, { id }) =>
    Effect.gen(function* () {
      const snapShots = yield* SnapShots.SnapShots;
      yield* snapShots.setAnimationDestination(id, node);
      return Component.noop;
    }),
);

// A thread's draft is keyed like the sidebar's row, so equal ids on two machines stay apart.
const storageKeyOf = (props: ComposerProps): string | null =>
  props.threadId !== undefined
    ? threadKey({ environmentId: props.environmentId, threadId: props.threadId })
    : (props.draftKey ?? null);

/** The key a thread's `/feedback` submissions and pending queued sends are kept under; "" without one. */
const threadKeyOf = (props: ComposerProps) =>
  props.threadId === undefined
    ? ""
    : threadKey({ environmentId: props.environmentId, threadId: props.threadId });

const canSendDirectly = (props: ComposerProps): props is ComposerProps & { threadId: ThreadId } =>
  props.sendsDirectly === true && props.threadId !== undefined;

type MentionablePullRequests = AsyncResult.AsyncResult<
  ReadonlyArray<PullRequestListEntry>,
  SourceControlApi.SourceControlError
>;

/** What the `@` and `#` menus read beyond the draft: the project's pull requests, the machines. */
interface MenuQueries {
  readonly pullRequests: MentionablePullRequests;
  readonly environments: AsyncResult.AsyncResult<MentionableEnvironments, unknown>;
}

/**
 * apps/web's `@` machine rows: only where the composer's environment offers links, and not in an
 * answer to an agent's question, which carries thread links, not machines.
 */
const environmentMatches = (
  model: ComposerView,
  props: ComposerProps,
  environments: MenuQueries["environments"],
  query: string,
  resolve: Messages,
) => {
  const found = Option.getOrNull(AsyncResult.value(environments));
  if (found === null || !found.offered || openQuestion(model, props) !== null) return [];
  return matchComposerEnvironmentItems(
    {
      environments: found.environments,
      linkedEnvironments: new Map(found.linked.map((entry) => [entry.environmentId, entry.label])),
      environmentId: props.environmentId,
      query,
    },
    resolve,
  );
};

const PULL_REQUEST_RESULT_LIMIT = 12;

/**
 * apps/web's `#` matches: digits filter the project's list, exact number first, then the thread's
 * linked pull requests, then newest; typed words put the linked ones that match ahead of the search.
 */
function pullRequestMatches(
  result: MentionablePullRequests,
  query: string,
  props: ComposerProps,
): ReadonlyArray<PullRequestMention> {
  const entries = Option.getOrElse(AsyncResult.value(result), () => []);
  const typed = query.trim();
  const linked =
    props.projectId === undefined
      ? []
      : composerPullRequestsFromLinks(props.threadPullRequests ?? [], props.projectId);
  const keyOf = threadPullRequestKeyOf;
  const matches = /^\d*$/.test(typed)
    ? numberedPullRequestMatches(entries, linked, typed, keyOf)
    : withLinkedComposerPullRequestsFirst({
        matches: entries,
        linked,
        query: typed,
        limit: PULL_REQUEST_RESULT_LIMIT,
        keyOf,
      });
  return matches.slice(0, PULL_REQUEST_RESULT_LIMIT).map((entry) => ({
    number: entry.number,
    title: entry.title,
    url: entry.url,
    repository: entry.repository,
    state: entry.state,
    isDraft: entry.isDraft,
  }));
}

function numberedPullRequestMatches<
  Entry extends ComposerPullRequestMatch,
  Linked extends ComposerPullRequestMatch,
>(
  entries: ReadonlyArray<Entry>,
  linked: ReadonlyArray<Linked>,
  typed: string,
  keyOf: (entry: Entry | Linked) => string,
): ReadonlyArray<Entry | Linked> {
  const matchesNumber = (entry: ComposerPullRequestMatch) => String(entry.number).includes(typed);
  const linkedMatches = linked.filter(matchesNumber);
  const linkedKeys = new Set(linkedMatches.map(keyOf));
  const unique = new Map<string, Entry | Linked>();
  for (const entry of [...entries.filter(matchesNumber), ...linkedMatches]) {
    if (!unique.has(keyOf(entry))) unique.set(keyOf(entry), entry);
  }
  const rank = (entry: Entry | Linked) => [
    Number(String(entry.number) === typed),
    Number(linkedKeys.has(keyOf(entry))),
    Date.parse(entry.updatedAt) || 0,
  ];
  return [...unique.values()].toSorted((left, right) => {
    const [a, b] = [rank(left), rank(right)];
    return (b[0] ?? 0) - (a[0] ?? 0) || (b[1] ?? 0) - (a[1] ?? 0) || (b[2] ?? 0) - (a[2] ?? 0);
  });
}

const reloadSkillsOf = (prompt: string, props: ComposerProps) => {
  const refresh = skillReloadRefresh({
    prompt,
    environmentId: props.environmentId,
    instanceId: props.provider,
    cwd: props.cwd,
  });
  return refresh === null ? {} : { reloadSkillsCwd: refresh.input.cwd };
};

const workspaceScanKey = (props: ComposerProps) => `${props.provider}\u0000${props.cwd}`;

/**
 * apps/web's workspace skill scan: the provider has not listed this workspace's skills yet, and
 * the scan asking it to has not finished. One that finishes without them ends the wait.
 */
const scanningWorkspace = (
  model: Pick<ComposerView, "catalog" | "scannedWorkspaces">,
  props: ComposerProps,
) =>
  props.cwd.length > 0 &&
  model.catalog !== null &&
  !model.scannedWorkspaces.includes(workspaceScanKey(props)) &&
  findCatalogProvider(model.catalog, props.provider)?.workspaces?.some(
    (entry) => entry.cwd === props.cwd,
  ) === false;

/**
 * The text apps/web's composer trigger reads: the draft, or while the agent asks, the answer the
 * prompt holds. An answer that can't be typed, or one with a literal starting text, has no menu.
 */
const menuSource = (
  model: Pick<ComposerModel, "draft" | "cursor" | "questionDraft" | "shownQuestion" | "voiceSend">,
  props: ComposerProps,
) => {
  if (frozenForVoiceSend(model)) return null;
  const question = openQuestion(model, props);
  if (question === null) return { text: model.draft, cursor: model.cursor, question: null };
  return answerTyping(question, props) && question.question.initialAnswer === undefined
    ? { text: question.customAnswer, cursor: question.draft.cursor, question }
    : null;
};

/** apps/web: `:skill` expands a skill file it can read, so remote-only (ACP) skills stay out. */
const colonSkillProvider = (provider: ComposerCatalogProvider | undefined, colon: boolean) =>
  provider === undefined || !colon
    ? provider
    : { ...provider, skills: provider.skills.filter(providerSkillHasFile) };

function menuStateOf(
  model: ComposerView,
  props: ComposerProps,
  { pullRequests, environments }: MenuQueries,
  resolve: Messages = mSource,
) {
  const source = menuSource(model, props);
  const trigger =
    source === null
      ? null
      : activeTrigger(
          source.text,
          source.cursor,
          model.dismissedTrigger,
          model.caretClosedTrigger,
          model.continuedTrigger,
        );
  const searched = trigger === null ? "" : composerSearchQuery(trigger);
  const results =
    trigger === null
      ? []
      : buildMenuItems(
          trigger,
          {
            fileResults:
              trigger.kind === "path" && model.fileQuery === searched ? model.fileResults : [],
            threadResults:
              trigger.kind === "path" && model.threadQuery === searched ? model.threadResults : [],
            projectResults:
              trigger.kind === "path" && model.threadQuery === searched ? model.projectResults : [],
            environmentResults:
              trigger.kind === "path"
                ? environmentMatches(model, props, environments, searched, resolve)
                : [],
            pullRequestResults:
              trigger.kind === "pull-request"
                ? pullRequestMatches(pullRequests, trigger.query, props)
                : [],
            modelOptions: props.modelOptions,
            currentThreadId: props.threadId,
            sideChatAvailable: canSendDirectly(props),
            sideChatDisabledReason: props.sideChatDisabledReason ?? null,
            provider: colonSkillProvider(
              providerForCwd(findCatalogProvider(model.catalog, props.provider), props.cwd),
              trigger.kind === "skill" && source?.text[trigger.rangeStart] === ":",
            ),
            settings: model.settings,
            freshContextAvailable: model.catalog?.freshContextSupported === true,
            forkAvailable: props.fork === true && holdsOnlyText(model),
            // Keys land in the message's own draft, so not in a question's answer.
            secretAvailable: secretPasteOf(props).store && openQuestion(model, props) === null,
            compactAvailable:
              source?.question === null &&
              trigger.kind === "slash-command" &&
              canSendDirectly(props) &&
              props.sendDisabledReason === undefined &&
              !props.isRunning &&
              model.attachments.length === 0 &&
              model.draft.slice(0, trigger.rangeStart).trim() === "" &&
              model.draft.slice(trigger.rangeEnd).trim() === "",
            slashCommandAtPromptStart:
              trigger.kind === "slash-command" &&
              source !== null &&
              isTriggerAtPromptStart(source.text, trigger),
          },
          resolve,
        );
  const searching =
    trigger?.kind === "path" &&
    ((props.cwd.length > 0 && model.fileQuery !== searched) || model.threadQuery !== searched);
  // apps/web: past a space, only names that contain the typed text are offered, and results
  // decide whether it is still a name.
  const { items, trigger: settledTrigger } = settleComposerSearch({
    trigger,
    results: [...results],
    isPending: searching,
  });
  const index =
    items.length === 0 ? 0 : ((model.menuIndex % items.length) + items.length) % items.length;
  const pullRequestProblem: PullRequestListProblem =
    props.projectId === undefined
      ? "unavailable"
      : AsyncResult.isFailure(pullRequests)
        ? "failed"
        : null;
  const pending =
    (trigger?.kind === "path" && model.fileQuery !== searched) ||
    ((trigger?.kind === "skill" || trigger?.kind === "slash-command") &&
      scanningWorkspace(model, props)) ||
    (trigger?.kind === "pull-request" &&
      pullRequestProblem === null &&
      (AsyncResult.isInitial(pullRequests) || AsyncResult.isWaiting(pullRequests)));
  return {
    trigger,
    settledTrigger,
    items,
    highlighted: items[index] ?? null,
    index,
    pending,
    pullRequestProblem,
  };
}

/** The permission mode the composer shows: a pick not yet saved, else the thread's. */
const effectiveRuntimeMode = (
  model: Pick<ComposerModel, "runtimeModeOverride">,
  props: ComposerProps,
) =>
  model.runtimeModeOverride ??
  (props.runtimeMode !== undefined && isRuntimeModeValue(props.runtimeMode)
    ? props.runtimeMode
    : null);

/** apps/web persistThreadSettingsForNextTurn's inputs, as far as they differ from the thread's. */
const nextTurnOf = (model: Pick<ComposerModel, "runtimeModeOverride">, props: ComposerProps) => {
  const runtimeMode = effectiveRuntimeMode(model, props);
  const next = {
    ...(props.checkoutBranch ? { branch: props.checkoutBranch } : {}),
    ...(runtimeMode !== null && runtimeMode !== props.runtimeMode ? { runtimeMode } : {}),
    ...(props.interactionMode !== "default" ? { interactionMode: "default" as const } : {}),
  };
  return Object.keys(next).length === 0 ? {} : { nextTurn: next };
};

const optionsFor = (model: Pick<ComposerModel, "optionsByModel">, props: ComposerProps) =>
  model.optionsByModel[modelKey(props.provider, props.model)] ?? props.modelSelectionOptions ?? [];

/** Why sending waits: the parent's reason, else the project's clone still running or failed. */
const sendBlockReason = (
  model: Pick<ComposerModel, "projectClone" | "pending" | "limitHeld">,
  props: ComposerProps,
  /** Files the draft lost, which the footer gets apart from the prompt text. */
  reattachCount: number,
  /** The draft's pending keys' reason, from `pendingKeysBlockReason`. */
  keysBlock: string | null,
) =>
  props.sendDisabledReason ??
  keysBlock ??
  projectCloneSendBlockReason(model.projectClone) ??
  limitHeldError(model, model.pending) ??
  reattachBlockReason(reattachCount);

/** apps/web's fileAttachmentCapabilityBlockReason: a file the server's limit no longer takes. */
const limitHeldError = (
  model: Pick<ComposerModel, "limitHeld">,
  entries: ReadonlyArray<{ readonly id: string; readonly error: string | null }>,
) => entries.find((entry) => model.limitHeld.includes(entry.id))?.error ?? null;

/**
 * apps/web's upload effect: files not uploaded yet whose size the server's known file limit
 * doesn't take (none at all when it takes no files), in the draft and in question answers.
 */
const oversizedUploads = (
  model: Pick<ComposerView, "pending" | "questionAttachments" | "catalog">,
  environmentId: string,
): ReadonlyArray<string> => {
  const catalog = model.catalog;
  if (catalog === null) return [];
  const oversized = (entry: {
    readonly type: "image" | "file";
    readonly uploaded: UploadedAttachment | null;
    readonly file: File;
  }) =>
    entry.type === "file" &&
    entry.uploaded === null &&
    !fileFitsUploadLimit(
      { sizeBytes: entry.file.size },
      catalog.fileAttachmentMaxBytes,
      environmentId,
    );
  return [...model.pending, ...model.questionAttachments]
    .filter(oversized)
    .map((entry) => entry.id);
};

/** Why a held file can't upload: too large for the limit, or a server that takes no files. */
const uploadLimitError = (catalog: ComposerView["catalog"], file: File, m: Messages) => {
  const limit = catalog?.fileAttachmentMaxBytes ?? null;
  return limit === null
    ? m(msg("This server does not accept file attachments right now. Remove the files to send."))
    : uploadTooLargeMessage(
        { name: file.name, sizeBytes: file.size },
        limit,
        catalog?.indirectUploadRoute ?? null,
        m,
      );
};

/**
 * apps/web's upload effect on a limit change: an upload the limit no longer takes stops and the
 * server drops it, leaving the file to block the send; one that fits again starts over.
 */
const changeUploadLimit = ($: ComposerStep, oversized: ReadonlyArray<string>) => {
  const m = messagesFor($.reads.i18n.locale);
  const catalog = viewOf($).catalog;
  const releasing = new Set(oversized.filter((id) => !$.model.limitHeld.includes(id)));
  const resuming = new Set($.model.limitHeld.filter((id) => !oversized.includes(id)));
  if (releasing.size === 0 && resuming.size === 0) return $.model;
  const hold = <A extends PendingAttachment | QuestionAttachment>(entry: A): A =>
    releasing.has(entry.id)
      ? { ...entry, status: "failed", error: uploadLimitError(catalog, entry.file, m) }
      : resuming.has(entry.id) && entry.status === "failed"
        ? { ...entry, status: "uploading", error: null }
        : entry;
  const stopped = $.model.pending.filter(
    (entry) => releasing.has(entry.id) && entry.status === "uploading",
  ).length;
  const resumed = [...$.model.pending, ...$.model.questionAttachments].filter(
    (entry) => resuming.has(entry.id) && entry.status === "failed",
  );
  const resumedPending = resumed.filter((entry) =>
    $.model.pending.some((candidate) => candidate.id === entry.id),
  ).length;
  return $.evolve({
    limitHeld: [...oversized],
    uploading: (n) => Math.max(0, n - stopped) + resumedPending,
    pending: (list) => list.map(hold),
    questionAttachments: (list) => list.map(hold),
  }).run(
    ...[...releasing].map((id) =>
      ReleaseUpload.make({ id, environmentId: $.props.environmentId, uploaded: false }),
    ),
    ...resumed.map((entry) => uploadFile($, entry.file, { pendingId: entry.id, retry: true })),
  );
};

/** apps/web: a file the draft lost blocks Send until it is attached again or removed. */
const reattachBlockReason = (count: number) =>
  count === 0
    ? null
    : count === 1
      ? msg("Attach the interrupted file again or remove it")
      : msg("Attach the interrupted files again or remove them");

/** The picker tab: the user's pick, else the current model's provider, else the first. */
const pickerTabOf = (
  model: Pick<ComposerView, "pickerProvider" | "catalog">,
  props: ComposerProps,
) => {
  const providers = enabledProviders(model.catalog);
  return (
    model.pickerProvider ??
    (providers.some((provider) => provider.instanceId === props.provider)
      ? props.provider
      : (providers[0]?.instanceId ?? props.provider))
  );
};

/** Bindings the prompt's own keydown resolves, so the document listener leaves them alone. */
const PROMPT_COMMANDS: ReadonlySet<string> = new Set([
  "composer.sendAlternate",
  "composer.sendBackground",
  "composer.sendAndNewThread",
  "thread.editQueuedMessage",
]);

/** Bindings the new-thread view acts on; the composer only reports them. */
const DRAFT_PARENT_COMMANDS: ReadonlySet<string> = new Set([
  "composer.host",
  "composer.cycleHost",
  "composer.workspace",
  "composer.branch",
  "composer.previousWorktree",
]);

const MODEL_JUMP_COMMANDS: ReadonlyArray<string> = MODEL_PICKER_JUMP_KEYBINDING_COMMANDS;

const DOCUMENT_COMMANDS: ReadonlySet<string> = new Set([
  "modelPicker.toggle",
  "modelPicker.previousProvider",
  "modelPicker.nextProvider",
  ...MODEL_JUMP_COMMANDS,
  "composer.effort",
  "composer.increaseEffort",
  "composer.decreaseEffort",
  "composer.mode",
  "composer.dictation",
  "composer.stash",
  "thread.steerQueuedMessage",
  ...DRAFT_PARENT_COMMANDS,
]);

/** apps/web names a recording "Voice" and plays it in its chip. */
const voiceRecord = (
  file: { readonly name: string; readonly mimeType: string; readonly sizeBytes: number },
  locale: string | undefined,
) => {
  const seconds = voiceMessageDuration(file);
  return seconds === null
    ? {}
    : { voiceSeconds: seconds, title: messagesFor(locale)(msg("Voice")) };
};

const composerFocusKey = (props: ComposerProps) => storageKeyOf(props) ?? "composer";

/**
 * What the prompt's chips name: landed attachments, staged files under the chips they take over
 * (a rewound message's, with apps/web's upload state), and the context annotations.
 */
export const promptEditorRecords = (
  model: Pick<
    ComposerView,
    | "draft"
    | "attachments"
    | "replacing"
    | "previews"
    | "unavailablePreviews"
    | "pending"
    | "reattach"
    | "annotations"
    | "screenshots"
  >,
  locale: string | undefined,
) => [
  ...attachmentContextRecords(model.draft, [
    ...model.attachments,
    ...(model.replacing?.existing ?? []),
  ]).map((record) => ({
    contextId: record.contextId,
    title: record.name,
    previewUrl:
      model.previews[record.attachmentId] ??
      model.replacing?.existingPreviews[record.attachmentId] ??
      null,
    previewUnavailable: model.unavailablePreviews?.includes(record.attachmentId) === true,
    size: formatAttachmentSize(record.sizeBytes, messagesFor(locale), locale),
    video: videoMimeType(record) !== null,
    ...voiceRecord(record, locale),
  })),
  ...model.pending.flatMap((entry) =>
    entry.replaces.map((contextId) => ({
      contextId,
      title: entry.file.name,
      previewUrl: entry.previewUrl,
      size: formatAttachmentSize(entry.file.size, messagesFor(locale), locale),
      video: videoMimeType({ name: entry.file.name, mimeType: entry.file.type }) !== null,
      ...voiceRecord(
        {
          name: entry.file.name,
          mimeType: entry.file.type,
          sizeBytes: entry.file.size,
        },
        locale,
      ),
      upload: entry.status,
      uploadError: entry.error,
    })),
  ),
  ...liveReattach(model).flatMap((file) =>
    file.replaces.map((contextId) =>
      // A saved image's bytes upload again once the draft loads: it is uploading, not lost.
      file.dataUrl === undefined
        ? {
            contextId,
            title: file.name,
            previewUrl: null,
            size: formatAttachmentSize(file.sizeBytes, messagesFor(locale), locale),
            reattach: true,
          }
        : {
            contextId,
            title: file.name,
            previewUrl: file.dataUrl,
            size: formatAttachmentSize(file.sizeBytes, messagesFor(locale), locale),
            upload: "uploading" as const,
            uploadError: null,
          },
    ),
  ),
  ...model.annotations.map((record) => {
    const details = annotationDetails(model, record);
    return {
      contextId: record.contextId,
      title:
        record.kind === "terminal"
          ? `${record.terminalLabel}\n${record.text.slice(0, 2_000)}`
          : record.kind === "preview-annotation"
            ? [record.pageTitle || record.pageUrl, record.comment.trim()]
                .filter((line) => line.length > 0)
                .join("\n\n")
            : record.label,
      previewUrl: null,
      ...(details === null ? {} : { details: contextDetailsLabel(details, messagesFor(locale)) }),
      ...(details?._tag === "ReviewComment" && isFileQuoteReviewComment(details.comment)
        ? { quote: true }
        : {}),
    };
  }),
];

/** What a draft's terminal, annotation or comment chip shows when pressed, as apps/web's popovers. */
const annotationDetails = (
  model: Pick<ComposerView, "attachments" | "previews" | "screenshots">,
  record: CitedContextRecord,
): ContextDetails | null => {
  switch (record.kind) {
    case "terminal":
      // apps/web: an expired excerpt keeps its tooltip, which says to add it again.
      return record.text.length > 0 ? { _tag: "Terminal", label: record.label, record } : null;
    case "preview-annotation": {
      const screenshot = model.attachments.find(
        (entry) => model.screenshots[entry.id] === record.contextId,
      );
      return {
        _tag: "PreviewAnnotation",
        label: record.label,
        record,
        screenshotUrl: (screenshot && model.previews[screenshot.id]) ?? null,
      };
    }
    case "review-comment":
      return reviewDetails(record.label, record);
    default:
      return null;
  }
};

const reviewDetails = (
  label: string,
  comment: Extract<ContextDetails, { _tag: "ReviewComment" }>["comment"],
): ContextDetails | null =>
  // A pull request named as a whole draws as its own chip, not these details.
  isPullRequestSummaryContext(comment) ? null : { _tag: "ReviewComment", label, comment };

/**
 * apps/web's ComposerThreadContextChip: each thread chip's card, which warns when the thread is
 * on a machine this one isn't linked to.
 */
const threadMentionRecords = (
  mentions: ReadonlyArray<ThreadMention>,
  environmentId: EnvironmentId,
  known: MentionableEnvironments | null,
) =>
  mentions.map((mention) => {
    const threadEnvironmentId = mention.environmentId ?? environmentId;
    return {
      contextId: threadContextRecord(
        { environmentId: threadEnvironmentId, threadId: mention.threadId },
        mention.title,
      ).contextId,
      title: null,
      previewUrl: null,
      thread: {
        environmentId: threadEnvironmentId,
        threadId: mention.threadId,
        title: mention.title,
        unreadable:
          threadEnvironmentId !== environmentId &&
          !(known?.linked ?? []).some((entry) => entry.environmentId === threadEnvironmentId),
      },
    };
  });

/** The pull request chip whose card shows, with what its record carries of the pull request. */
const pullRequestCardOf = (
  card: ComposerView["pullRequestCard"],
  reviewComments: ReadonlyArray<ReviewCommentContext>,
) => {
  if (card === null) return null;
  const details = reviewComments.find(
    (entry) => reviewCommentContextId(entry.id) === card.contextId,
  )?.pullRequest;
  return details === undefined ? null : { anchorId: card.anchorId, details };
};

/** The details of the chip `contextId` names, from the draft's records. */
const contextDetailsOf = (
  model: Pick<ComposerView, "attachments" | "previews" | "screenshots" | "annotations">,
  reviewComments: ReadonlyArray<ReviewCommentContext>,
  contextId: string,
): ContextDetails | null => {
  const comment = reviewComments.find((entry) => reviewCommentContextId(entry.id) === contextId);
  if (comment !== undefined) return reviewDetails(reviewCommentContextLabel(comment), comment);
  const record = model.annotations.find((entry) => entry.contextId === contextId);
  return record === undefined ? null : annotationDetails(model, record);
};

const questionPlaceholder = (progress: QuestionProgress) =>
  progress.question.allowCustomAnswer === false
    ? msg("Choose an option above")
    : progress.question.options.length === 0
      ? msg("Type your answer")
      : msg("Type your own answer, or leave this blank to use the selected option");

/**
 * The agent's open question, which the prompt answers while it is there. One that arrived while
 * the user was typing waits until typing pauses (apps/web's typing guard).
 */
const openQuestion = (
  model: Pick<ComposerModel, "questionDraft" | "shownQuestion">,
  props: ComposerProps,
) =>
  props.pendingQuestion != null && props.pendingQuestion.requestId === model.shownQuestion
    ? questionProgress(props.pendingQuestion, model.questionDraft)
    : null;

/** apps/web's COMPOSER_TYPING_IDLE_MS. */
const TYPING_IDLE = "1500 millis";

/** Typing stopped: a sent prompt, a pause, or leaving the prompt shows any held question. */
const typingStopped = (model: Pick<ComposerModel, "heldQuestion" | "shownQuestion">) => ({
  typingEdits: 0,
  heldQuestion: null,
  shownQuestion: model.heldQuestion ?? model.shownQuestion,
});

/** apps/web: a choice-only question takes no typing, and nothing is typed while it is sent. */
const answerTyping = (progress: QuestionProgress, props: ComposerProps) =>
  progress.question.allowCustomAnswer !== false &&
  props.answeringQuestion !== true &&
  progress.pending.canRespond;

/** apps/web's single-select pause: the picked option shows a moment before the question moves on. */
const WaitBeforeAdvance = Command.make(
  "t3/ComposerWaitBeforeAdvance",
  { args: { requestId: RuntimeRequestId, questionId: Schema.String } },
  ({ requestId, questionId }) =>
    Effect.as(
      Effect.sleep(OPTION_ADVANCE_DELAY),
      ComposerMessage.ElapsedOptionPause({ requestId, questionId }),
    ),
);

// apps/web's PullRequestLinkPreview close delay.
const WaitBeforePullRequestCardClose = Command.make(
  "t3/ComposerWaitBeforePullRequestCardClose",
  {},
  () => Effect.sleep("120 millis").pipe(Effect.as(ComposerMessage.ElapsedPullRequestCardClose())),
);

/**
 * apps/web's EnvironmentContextChip: the name this client knows the machine by, and whether the
 * machine is one of this client's.
 */
const environmentChipRecords = (
  annotations: ReadonlyArray<CitedContextRecord>,
  known: MentionableEnvironments | null,
  m: Messages,
) =>
  annotations.flatMap((record) => {
    if (record.kind !== "environment") return [];
    const environment = known?.environments.find(
      (entry) => entry.environmentId === record.environmentId,
    );
    const label = environment?.label.trim() || record.label;
    return [
      {
        contextId: record.contextId,
        title: environment ? m(msg("T3 Code environment")) : m(msg("Machine not in this app")),
        previewUrl: null,
        label,
        ariaLabel: m(msg`Machine, ${{ label }}`),
        // apps/web's resolveEnvironmentMachineKind: a machine this client has no config for is a server.
        machine: environment?.machine ?? ("server" as const),
      },
    ];
  });
/** apps/web's highlighted stash entry: the one the user moved to, or else the first. */
const highlightedStash = (model: Pick<ComposerModel, "stash" | "stashHighlight">) =>
  model.stash.find((entry) => entry.id === model.stashHighlight) ?? model.stash[0];

/**
 * apps/web's ComposerStashMenu keys while the stash is open: arrows move the highlight, Enter
 * restores it and Mod+Backspace deletes it. Shift and Alt leave each to the editor.
 */
const stashKeyMessage = (
  press: Pick<Html.KeyPayload, "key" | "shift" | "alt" | "meta" | "ctrl" | "repeat">,
  model: Pick<ComposerModel, "panel" | "stash" | "stashHighlight">,
): ComposerMessage | null => {
  if (model.panel !== "stash") return null;
  const modified = press.shift || press.alt || press.meta || press.ctrl;
  if (press.key === "ArrowDown" || press.key === "ArrowUp") {
    if (model.stash.length === 0 || modified) return null;
    return ComposerMessage.MovedStashHighlight({ delta: press.key === "ArrowDown" ? 1 : -1 });
  }
  const highlighted = highlightedStash(model);
  if (press.key === "Enter" && !modified && highlighted !== undefined) {
    return press.repeat
      ? ComposerMessage.RepeatedStashKey()
      : ComposerMessage.RestoredStash({ id: highlighted.id });
  }
  if (
    press.key === "Backspace" &&
    (press.meta || press.ctrl) &&
    !press.shift &&
    !press.alt &&
    highlighted !== undefined
  ) {
    return press.repeat
      ? ComposerMessage.RepeatedStashKey()
      : ComposerMessage.DeletedStash({ id: highlighted.id });
  }
  return null;
};

const composerTheme = (props: Pick<ComposerProps, "theme">) =>
  props.theme ??
  (typeof document !== "undefined" && document.documentElement.classList.contains("dark")
    ? "dark"
    : "light");

/** What the prompt editor draws: the draft, and what its chips name. */
const promptEditorArgs = (
  model: ComposerView,
  props: ComposerProps,
  provider: ComposerCatalogProvider | undefined,
  locale: string | undefined,
  attributes: Record<string, string>,
  reviewComments: ReadonlyArray<ReviewCommentContext>,
  m: Messages,
  environments: MentionableEnvironments | null = null,
) => ({
  draftKey: storageKeyOf(props),
  value: model.draft,
  cursor: model.cursor,
  editSeq: model.promptEditSeq,
  // apps/web's freezesEditor: a send waiting on the transcript locks the draft it will send.
  disabled: frozenForVoiceSend(model),
  richText: model.settings.richText,
  autoFocus: props.autoFocus === true,
  skills: (provider?.skills ?? []).flatMap((skill) =>
    isProviderSkillUserInvocable(skill)
      ? [
          {
            name: skill.name,
            label: formatProviderSkillDisplayName(skill),
            description: skill.shortDescription?.trim() || skill.description?.trim() || null,
          },
        ]
      : [],
  ),
  // apps/web's matchComposerModelItems offers only providers the picker does.
  models: (model.catalog?.providers ?? [])
    .filter((entry) => entry.pickerReady)
    .flatMap((entry) =>
      entry.models.map((option) => ({
        instanceId: entry.instanceId,
        model: option.slug,
        label: option.name,
      })),
    ),
  records: [
    // Listed first, so a machine's chip finds its own details.
    ...environmentChipRecords(model.annotations, environments, m),
    ...threadMentionRecords(model.threadMentions, props.environmentId, environments),
    ...promptEditorRecords(model, locale),
    // apps/web's ReviewCommentContextChip details: the lines, then the comment.
    ...reviewComments.map((comment) => {
      const details = reviewDetails(reviewCommentContextLabel(comment, m), comment);
      return {
        contextId: reviewCommentContextId(comment.id),
        title: `${reviewCommentContextLabel(comment, m)}\n\n${comment.text}`,
        previewUrl: null,
        ...(details === null ? {} : { details: contextDetailsLabel(details, m) }),
        ...(details !== null && isFileQuoteReviewComment(comment) ? { quote: true } : {}),
        ...(comment.pullRequest === undefined ? {} : { pullRequest: comment.pullRequest }),
      };
    }),
  ],
  openCitationStart: model.citationComment?.start ?? null,
  locale: locale ?? null,
  attributes,
  pasteAttachLimit: pasteAttachLimit(model),
  copyContext: {
    environmentId: props.environmentId,
    threadId: props.threadId ?? null,
    records: draftContextRecords(model, props.environmentId, reviewComments),
  },
  appFormattingChords: appFormattingChords(model, props),
  secretPaste: secretPasteOf(props),
  submitRequest: model.pendingSend?.seq ?? 0,
  codeLanguage: model.codeLanguageChange ?? null,
});

/** apps/web's hasCommandForKeyDown, for the mark chords: those the keymap binds to a command here. */
const appFormattingChords = (model: ComposerView, props: ComposerProps) => {
  const mac = isMacPlatform(currentPlatform());
  return RICH_TEXT_FORMATTING_CHORDS.filter((chord) => {
    const shift = chord.startsWith("shift+");
    const key = chord.slice(chord.length - 1);
    const press = {
      key: shift ? key.toUpperCase() : key,
      code: `Key${key.toUpperCase()}`,
      meta: mac,
      ctrl: !mac,
      alt: false,
      shift,
      editable: true,
    };
    return resolveComposerCommand(press, model, props, true) !== null;
  });
};

const activeElementMatches = (selector: string) =>
  typeof document !== "undefined" && focusedActiveElement()?.closest(selector) != null;

/**
 * apps/web: with an open question's options shown, digits 1-9 pick its options, unless the key is
 * typed into a field or a dialog, menu or popup has it. In the answer box, where a bare digit
 * types, Option (Alt) and a digit picks instead.
 */
const questionOptionForKey = (
  press: Pick<Html.KeyPayload, "key" | "code" | "meta" | "ctrl" | "alt" | "shift" | "editable"> & {
    readonly modal: boolean;
  },
  model: Pick<ComposerModel, "questionDraft" | "shownQuestion" | "panel">,
  props: ComposerProps,
  inAnswerBox = false,
): string | null => {
  const digit = inAnswerBox
    ? answerBoxShortcutDigit(press)
    : press.meta || press.ctrl || press.alt || press.editable || press.modal
      ? null
      : /^[1-9]$/.test(press.key)
        ? Number(press.key)
        : null;
  if (digit === null) return null;
  const question = openQuestion(model, props);
  if (
    question === null ||
    !question.pending.canRespond ||
    props.answeringQuestion === true ||
    question.draft.collapsed === question.question.id ||
    (!inAnswerBox &&
      activeElementMatches(
        '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
      )) ||
    // apps/web: an open menu, dialog, the stash drawer or a fullscreen app keeps the digit, even
    // when focus stayed in the answer box.
    model.panel === "stash" ||
    openEscapeLayer() !== null ||
    queryOnScreen("[data-mcp-app-fullscreen]") !== null
  ) {
    return null;
  }
  return question.question.options[digit - 1]?.value ?? null;
};

/**
 * apps/web's answer-box digit: Option+digit, plus Control+digit on macOS, read from the key's code.
 * Numpad is left out (Alt+numpad types character codes on Windows). On macOS, an Option+digit that
 * types printable ASCII (UK `#`, German `[`) keeps typing.
 */
const answerBoxShortcutDigit = (
  press: Pick<Html.KeyPayload, "key" | "code" | "meta" | "ctrl" | "alt" | "shift">,
): number | null => {
  if (press.meta || press.shift) return null;
  const isMac = isMacPlatform(currentPlatform());
  const optionDigit = press.alt && !press.ctrl;
  const controlDigit = press.ctrl && !press.alt && isMac;
  if (!optionDigit && !controlDigit) return null;
  if (optionDigit && isMac && /^[!-/:-~]$/.test(press.key)) return null;
  const match = /^Digit([1-9])$/.exec(press.code);
  return match ? Number(match[1]) : null;
};

/** apps/web marks the option keys with the modifier they need while the answer box has focus. */
const questionShortcutPrefix = (model: Pick<ComposerModel, "promptFocused">) =>
  model.promptFocused ? (isMacPlatform(currentPlatform()) ? "⌥" : "Alt+") : "";

/** The command a key press runs under the user's keymap, with the composer's `when` context. */
const resolveComposerCommand = (
  press: KeyPressLike,
  model: ComposerView,
  props: ComposerProps,
  composerFocus: boolean,
) =>
  resolveShortcutCommand(press, {
    keybindings: model.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
    // apps/web's getShortcutContext: the chat's terminal drawer and right panel, then the
    // composer's own state and where focus sits.
    context: {
      terminalOpen: false,
      previewOpen: false,
      rightPanelOpen: false,
      ...model.threadShortcuts,
      ...props.chatShortcuts,
      composerFocus,
      // apps/web: a queued edit, a question's answer, dictation or an attachment owns the composer.
      composerEmpty:
        model.replacing === null &&
        props.pendingQuestion == null &&
        model.attachments.length === 0 &&
        model.pending.length === 0 &&
        model.annotations.length === 0 &&
        model.uploading === 0 &&
        model.voice === "idle" &&
        model.draft.trim().length === 0,
      composerRequiresModifier: composerRequiresModifier(model.settings.sendShortcut, model.draft),
      turnRunning: props.isRunning,
      draftThreadRoute: props.threadId === undefined,
      terminalFocus: activeElementMatches("[data-terminal-owner]"),
      ...composerShortcutValues(model, props),
    },
  });

/** Ctrl+Enter alone off a Mac, which apps/web gives to the queue before a migrated Mod+Enter. */
const isPlainCtrlEnter = (press: KeyPressLike) =>
  press.key === "Enter" &&
  press.ctrl &&
  !press.meta &&
  !press.shift &&
  !press.alt &&
  !isMacPlatform(currentPlatform());

/** The composer's part of apps/web's getShortcutContext, which the chat's other shortcuts read. */
const composerShortcutValues = (model: ComposerView, props: ComposerProps): ShortcutValues => ({
  modelPickerOpen: model.panel === "model",
  // apps/web's Escape stop waits for dictation, the composer's open panels and an opened usage
  // limits card to take Escape.
  composerTakesEscape: dictating(model) || model.panel !== "none" || model.usageLimits !== null,
  composerEmpty: composerShortcutEmpty({
    editingQueuedMessage: model.replacing !== null,
    pendingQuestion: props.pendingQuestion != null,
    hasNonPromptContent:
      model.attachments.length > 0 ||
      model.pending.length > 0 ||
      model.reattach.length > 0 ||
      model.annotations.length > 0 ||
      model.threadMentions.length > 0 ||
      model.replyTo !== null,
    preparingImages: model.uploading > 0,
    pendingDraftWork: model.previewFilesPending || model.skillTextRead !== null,
    dictating: dictating(model),
    prompt: model.draft,
  }),
  composerRequiresModifier: composerRequiresModifier(model.settings.sendShortcut, model.draft),
});

/** The chat whose shortcut context the composer shares: its thread, or its draft's. */
const shortcutScopeOf = (props: ComposerProps) => props.shortcutScope ?? props.threadId;

const shortcutScopeSubscriptions = (props: ComposerProps, values: ShortcutValues) => {
  const scope = shortcutScopeOf(props);
  if (scope === undefined) return [];
  const chat = props.chatShortcuts;
  return [
    chat !== undefined &&
      Subscription.make("shortcut-publish-chat", `${scope}:${shortcutValuesKey(chat)}`, () =>
        Stream.unwrap(
          Effect.map(ThreadShortcutContext, (context) => context.publish(scope, "thread", chat)),
        ),
      ),
    Subscription.make("shortcut-publish", `${scope}:${shortcutValuesKey(values)}`, () =>
      Stream.unwrap(
        Effect.map(ThreadShortcutContext, (context) => context.publish(scope, "composer", values)),
      ),
    ),
    Subscription.make("shortcut-watch", scope, () =>
      Stream.unwrap(
        Effect.map(ThreadShortcutContext, (context) =>
          context
            .watch(scope)
            .pipe(Stream.map((values) => ComposerMessage.ChangedThreadShortcuts({ values }))),
        ),
      ),
    ),
  ];
};

/** Whether the composer acts on `command` now; others keep the browser's default. */
/** The focused element's modal holds this composer's prompt. */
const composerInModalOf = (active: Element | null, props: ComposerProps) => {
  const modal = active?.closest('dialog[open],[role="dialog"][aria-modal="true"]');
  const key = composerFocusKey(props);
  return [...(modal?.querySelectorAll("[data-composer-key]") ?? [])].some(
    (prompt) => prompt.getAttribute("data-composer-key") === key,
  );
};

const handlesDocumentCommand = (
  command: string,
  model: Pick<ComposerModel, "panel" | "voice">,
  props: ComposerProps,
) => {
  if (!DOCUMENT_COMMANDS.has(command)) return false;
  if (DRAFT_PARENT_COMMANDS.has(command)) return props.threadId === undefined;
  if (command === "thread.steerQueuedMessage") return props.hasQueuedMessages === true;
  if (command === "composer.dictation")
    return model.voice === "idle" || model.voice === "recording" || model.voice === "starting";
  if (command === "composer.mode") return props.runtimeMode !== undefined;
  if (MODEL_JUMP_COMMANDS.includes(command)) return model.panel === "model";
  return true;
};

/** Menus the resting phone composer's controls open, which leave it resting. */
const RESTING_CONTROL_PANELS: ReadonlySet<ComposerPanel> = new Set([
  "model",
  "runtime",
  "overflow",
]);

/** apps/web's message action pill, which a question's Submit and Next are drawn as. */
const MESSAGE_ACTION_PILL =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-message-action font-medium text-base text-message-action-foreground shadow-xs shadow-message-action/24 outline-none hover:bg-message-action-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 disabled:shadow-none sm:text-sm";

const FOOTER_FIELDS = [
  "catalog",
  "keybindings",
  "settings",
  "panel",
  "modelQuery",
  "favorites",
  "modelIndex",
  "pickerProvider",
  "pickerPermissionsOpen",
  "expandedLegacy",
  "expandedSubProviders",
  "stash",
  "voice",
  "keepFullHistory",
  "optionsByModel",
  "runtimeModeOverride",
  "defaultRuntimeMode",
  "uploading",
  "projectClone",
  "pending",
  "limitHeld",
  "replacing",
  "stopPhase",
  "alternateHeld",
  "folderPickable",
  "scannedWorkspaces",
  "permissionsOverflow",
  "permissionsCompact",
  "sendAfterUpload",
  "notices",
  "voiceTarget",
  "voiceRaw",
  "voiceRawChoice",
  "voiceError",
  "voiceBusyElsewhere",
  "voiceDisconnected",
  "voiceSetup",
  "voiceSend",
] as const satisfies ReadonlyArray<keyof ComposerView>;

/** Everything in the Model the footer shows: the prompt text is not in it. */
type FooterModel = Pick<ComposerView, (typeof FOOTER_FIELDS)[number]>;

// One entry per footer field, so `h.lazy` compares each with `===`.
const footerInputs = (model: ComposerView) => FOOTER_FIELDS.map((field) => model[field]);

const footerModelFrom = (inputs: ReadonlyArray<unknown>) =>
  Object.fromEntries(FOOTER_FIELDS.map((field, index) => [field, inputs[index]])) as FooterModel;

const attachIcon = (h: Html.H<ComposerMessage>) =>
  // The clip's weight sits in its upper loop; 1px down reads as centered on the row.
  LucideIcon(h, Paperclip, { size: 16 }).attr(
    "class",
    "pointer-events-none size-4 shrink-0 translate-y-px",
  );

/**
 * apps/web's ComposerAttachButton: one button that picks files, or a Files / Folder menu when a
 * folder on this computer can be mentioned.
 */
function AttachButton(
  h: Html.H<ComposerMessage>,
  model: Pick<ComposerView, "folderPickable" | "panel">,
  m: Messages,
  /** The environment can keep a key out of chat; the button then opens a menu with Secret…. */
  addSecret: boolean,
) {
  if (!model.folderPickable && !addSecret) {
    return WithTooltip(h, {
      id: "attach",
      label: m(msg("Attach files")),
      element: h.button
        .attr("type", "button")
        .attr("aria-label", m(msg("Attach files")))
        .class(COMPOSER_ICON_BUTTON)
        .on("click", ComposerMessage.PressedAttach())
        .children(attachIcon(h)),
    });
  }
  const label = !addSecret
    ? m(msg("Attach files or a folder"))
    : model.folderPickable
      ? m(msg("Attach"))
      : m(msg("Attach files or a secret"));
  const secretLabel = m(
    msg({
      context: "attach menu item, opens a dialog to add an API key or password to the message",
    })`Secret…`,
  );
  const item = (icon: LucideIconNode, text: string) => [
    LucideIcon(h, icon, { size: 16 }).attr("class", "pointer-events-none size-4 shrink-0"),
    h.span.children(text),
  ];
  return Menu.Root(h, {
    key: "attach-menu",
    props: {
      open: model.panel === "attach",
      items: [
        {
          value: "files",
          label: m(msg({ context: "attach menu item, opens a file picker" })`Files…`),
        },
        ...(model.folderPickable
          ? [
              {
                value: "folder",
                label: m(msg({ context: "attach menu item, opens a folder picker" })`Folder…`),
              },
            ]
          : []),
        ...(addSecret ? [{ value: "secret", label: secretLabel }] : []),
      ],
      side: "top",
      align: "start",
    },
    onEmit: Menu.events(h, {
      onOpen: () => ComposerMessage.ToggledAttachMenu({ open: true, refocus: false }),
      onClose: (reason) =>
        ComposerMessage.ToggledAttachMenu({
          open: false,
          refocus: reason === "escape-key" || reason === "item-press",
        }),
      onPick: (value) =>
        value === "folder"
          ? ComposerMessage.PressedPickFolder()
          : value === "secret"
            ? ComposerMessage.PressedAddSecret()
            : ComposerMessage.PressedAttach(),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        WithTooltip(h, {
          id: "attach",
          label,
          element: menu
            .trigger({ element: h.button })
            .attr("type", "button")
            .attr("aria-label", label)
            .class(COMPOSER_ICON_BUTTON)
            .children(attachIcon(h)),
        }),
        Menu.Popup(h, menu).children(
          Menu.Item(h, menu, { value: "files" }).children(
            ...item(FileIcon, m(msg({ context: "attach menu item, opens a file picker" })`Files…`)),
          ),
          model.folderPickable &&
            Menu.Item(h, menu, { value: "folder" }).children(
              ...item(
                FolderIcon,
                m(msg({ context: "attach menu item, opens a folder picker" })`Folder…`),
              ),
            ),
          addSecret &&
            Menu.Item(h, menu, { value: "secret" }).children(...item(KeyRound, secretLabel)),
        ),
      ),
  });
}

/** apps/web's PastedSecretChips: each pending key's chip, a repeated name marked. */
function PendingKeyChips(
  h: Html.H<ComposerMessage>,
  keys: PendingKeys,
  draft: string,
  busy: boolean,
) {
  const savedNames = savedKeyNames(draft);
  const takenNames = [...savedNames, ...keys.map((key) => key.name)];
  const seen = new Set(savedNames);
  return h.div
    .key("pending-keys")
    .class("flex flex-wrap gap-1.5 pt-2")
    .children(
      keys.map((item) => {
        const duplicate = seen.has(item.name);
        seen.add(item.name);
        return PastedSecretChip(h, {
          key: `pending-key:${item.id}`,
          props: { item, duplicate, takenNames, busy },
          onEmit: (event) => {
            switch (event._tag) {
              case "Removed":
                return ComposerMessage.PressedRemoveKey({ id: item.id });
              case "PastedAsIs":
                return ComposerMessage.PressedPasteKeyAsIs({ id: item.id });
              case "Renamed":
                return ComposerMessage.RenamedKey({ id: item.id, name: event.name });
              case "Replaced":
                return ComposerMessage.PressedReplaceKey({ id: item.id });
            }
          },
        });
      }),
    );
}

/**
 * apps/web's collapsed mobile prompt row: the prompt (or its placeholder) in one line, which
 * opens the composer, beside Send, or Stop while a turn runs with nothing to send.
 */
function RestingRow(
  h: Html.H<ComposerMessage>,
  model: ComposerView,
  props: ComposerProps,
  m: Messages,
  promptText: string,
  suggestion: string | null,
) {
  const hasContent = model.draft.trim().length > 0 || model.attachments.length > 0;
  const held = model.sendAfterUpload && model.uploading > 0;
  const showResume =
    props.canResume === true && !hasContent && model.uploading === 0 && model.replacing === null;
  const noProvider =
    model.catalog !== null &&
    findCatalogProvider(model.catalog, props.provider) === undefined &&
    props.selectedModels === undefined;
  const compacts =
    props.compactBeforeSendTokens !== undefined && canSendDirectly(props) && !model.keepFullHistory;
  const stopWaiting = model.stopPhase === "pending" || model.stopPhase === "timedOut";
  const disabled =
    props.isRunning ||
    props.isSending ||
    held ||
    // The prompt never rests while pending keys wait, so they never hold this row's send.
    sendBlockReason(model, props, lostFiles(model).length, null) !== null ||
    noProvider ||
    model.notices.connection !== null ||
    (!hasContent && !showResume);
  const label = held
    ? m(msg("Sending when ready"))
    : showResume
      ? m(msg("Resume thread"))
      : compacts
        ? m(msg("Open composer to compact and send"))
        : m(msg("Send message"));
  const preview = replaceComposerContextReferences(promptText, (reference) => reference.label)
    .replace(/\s+/g, " ")
    .trim();
  return h.div
    .key("resting-row")
    .class("flex items-center justify-between gap-2 px-3 py-2")
    .children(
      h.button
        .attr("type", "button")
        .attr("data-chat-composer-transition-prompt", "true")
        .attr("aria-label", m(msg("Expand composer")))
        .class(
          "min-w-0 flex-1 truncate bg-transparent p-0 text-left text-sm focus:outline-none",
          preview.length > 0 ? "text-foreground" : "text-placeholder",
        )
        .on("pointerdown", () => undefined, { preventDefault: "always" })
        .on("click", ComposerMessage.PressedRestingPrompt())
        .children(
          preview.length > 0
            ? preview
            : noProvider
              ? m(msg("Enable a provider in Settings"))
              : suggestion !== null
                ? h.span.attr("dir", "auto").class("block truncate text-start").children(suggestion)
                : m(msg("Ask anything...")),
        ),
      (props.isRunning || stopWaiting) && !hasContent && model.replacing === null
        ? h.span
            .key("stop")
            .attr("data-chat-composer-collapsed-controls", "true")
            .class("flex shrink-0")
            .children(
              StopButton(h, m, model.stopPhase === "pending", stopShortcutLabel(model, props)),
            )
        : h.button
            .key("send")
            .attr("type", "button")
            .attr("aria-label", label)
            .attr("disabled", disabled ? "" : undefined)
            .attr("aria-busy", held || props.isSending ? "true" : undefined)
            .class(
              "flex size-8 shrink-0 items-center justify-center rounded-full bg-message-action text-message-action-foreground hover:bg-message-action-hover disabled:opacity-64",
            )
            .on("pointerdown", () => undefined, { preventDefault: "always" })
            .on(
              "click",
              compacts && !showResume
                ? ComposerMessage.PressedRestingPrompt()
                : (click) =>
                    ComposerMessage.PressedSend({ alternate: false, press: pointerPress(click) }),
            )
            .children(
              held || props.isSending
                ? Spinner(h, { size: 14, resolve: m }).attr("aria-hidden", "true")
                : showResume
                  ? LucideIcon(h, Play, { size: 16 }).attr("class", "size-4 fill-current")
                  : h
                      .el("svg")
                      .attrs({
                        width: "16",
                        height: "16",
                        viewBox: "0 0 16 16",
                        fill: "none",
                        "aria-hidden": "true",
                      })
                      .children(
                        h.el("path").attrs({
                          d: "M8 3L8 13M8 3L4 7M8 3L12 7",
                          stroke: "currentColor",
                          "stroke-width": "2",
                          "stroke-linecap": "round",
                          "stroke-linejoin": "round",
                        }),
                      ),
            ),
    );
}

/** apps/web's stopShortcutLabel: a side chat's Escape stays with its own pane. */
const stopShortcutLabel = (
  model: { readonly keybindings: ComposerView["keybindings"] },
  props: Pick<ComposerProps, "sideChat">,
) =>
  props.sideChat === true
    ? null
    : shortcutLabelForCommand("thread.stop", {
        keybindings: model.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
        context: { composerEmpty: true, turnRunning: true },
      });

/** apps/web's StopGenerationButton. */
const StopButton = (
  h: Html.H<ComposerMessage>,
  m: Messages,
  stopping: boolean,
  shortcut: string | null,
) =>
  WithTooltip(h, {
    id: "stop",
    label: stopping
      ? m(msg("Stopping…"))
      : shortcut !== null
        ? m(msg`Interrupt (${{ shortcut }})`)
        : m(msg({ context: "verb, stops the running agent" })`Interrupt`),
    element: h.button
      .attr("type", "button")
      .attr("aria-label", stopping ? m(msg("Stopping")) : m(msg("Stop generation")))
      .attr("disabled", stopping ? "" : undefined)
      .class(
        "flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 inset-shadow-[0_1px_rgb(255_255_255/16%)] transition-colors duration-150 hover:bg-destructive active:inset-shadow-[0_1px_rgb(0_0_0/8%)] active:shadow-none disabled:cursor-default disabled:opacity-64 disabled:hover:bg-destructive/90 sm:h-8 sm:w-8 [&_svg]:pointer-events-none",
      )
      .on("click", (click) => ComposerMessage.PressedStop({ press: pointerPress(click) }))
      .children(
        h
          .el("svg")
          .attrs({
            width: "12",
            height: "12",
            viewBox: "0 0 12 12",
            fill: "currentColor",
            "aria-hidden": "true",
          })
          .children(h.el("rect").attrs({ x: "2", y: "2", width: "8", height: "8", rx: "1.5" })),
      ),
  });

/**
 * The composer's footer: attach, pickers, voice and send. Built through `h.lazy` from everything
 * but the prompt text, so a keystroke reuses it instead of rebuilding the pickers and tooltips.
 */
const permissionsFit = (host: "self" | "parent") =>
  MeasurePermissionsFit({ host }).pipe(
    Mount.map((fit) => ComposerMessage.ChangedPermissionsFit(fit)),
  );

/**
 * Where the permissions chip or its overflow menu sits in a controls row. The one not shown stays
 * in the row, out of flow and unreachable, so the row's measurement still knows its width.
 */
const PermissionsSlot = (h: Html.H<ComposerMessage>, slot: "chip" | "overflow", shown: boolean) =>
  h.div
    .key(slot === "chip" ? "permissions-chip" : "permissions-overflow")
    .attr(slot === "chip" ? "data-permissions-chip" : "data-permissions-overflow", "true")
    .attr("aria-hidden", shown ? undefined : "true")
    .attr("inert", shown ? undefined : "")
    .class("flex shrink-0 items-center", !shown && "pointer-events-none invisible absolute end-0");

const NO_LIMITS: ReadonlyArray<ProviderRuntimeModeLimit> = [];

/**
 * apps/web's resolveRuntimeModeOptions: a mode the policy refuses, or one the provider cannot run
 * in this folder, stays listed but can't be picked, and says why.
 */
const runtimeModeReasonsOf = (
  props: ComposerProps,
  modes: ReadonlyArray<RuntimeModeValue>,
  limits: ReadonlyArray<ProviderRuntimeModeLimit>,
  m: Messages,
): RuntimeModeReasons =>
  Object.fromEntries(
    modes.flatMap((mode) => {
      const reason =
        props.runtimeModeDenials?.[mode]?.title ?? providerRuntimeModeLimitMessage(limits, mode, m);
      return reason === undefined ? [] : [[mode, reason]];
    }),
  );

function ComposerFooter(
  h: Html.H<ComposerMessage>,
  props: ComposerProps,
  m: Messages,
  hasContent: boolean,
  reattachCount: number,
  /** The open question's index, or -1 with none; its actions take the send button's place. */
  questionIndex: number,
  lastQuestion: boolean,
  questionReady: boolean,
  /** The open question takes a typed (or dictated) answer. */
  questionTyping: boolean,
  /** The open question takes files with its answer (apps/web's supportsQuestionAttachments). */
  questionFiles: boolean,
  /** The prompt asks for Ultrathink, which the effort label then names. */
  promptUltrathink: boolean,
  /** apps/web's showInlineRestingControls: the resting phone composer keeps only its controls. */
  resting: boolean,
  /** The modes the provider cannot run in this folder, from the server. */
  runtimeModeLimits: ReadonlyArray<ProviderRuntimeModeLimit>,
  /** Why the draft's pending keys hold its send, from `pendingKeysBlockReason`. */
  keysBlock: string | null,
  /** The draft's pending keys, which Secure key / Secure all stores. */
  pendingKeyCount: number,
  secureKeysDisabled: boolean,
  /** The attach menu offers Secret…, as apps/web's `onAddSecret`. */
  secretAddable: boolean,
  ...inputs: ReadonlyArray<unknown>
) {
  const model = footerModelFrom(inputs);
  const asking = questionIndex >= 0;
  const answering = props.answeringQuestion === true;
  const currentKey = modelKey(props.provider, props.model);
  const currentOption = props.modelOptions.find(
    (opt) => modelKey(opt.provider, opt.model) === currentKey,
  );
  const catalogModel = findCatalogModel(model.catalog, props.provider, props.model);
  const modelName = catalogModel?.name ?? currentOption?.modelLabel ?? props.model;
  const catalogProvider = findCatalogProvider(model.catalog, props.provider);
  const descriptors = currentDescriptors(catalogModel, optionsFor(model, props));
  const pickerOptions = pickerModelOptions(model, props);
  // apps/web's showProviderUnavailable: the catalog is known and has no entry for this provider.
  const noProvider =
    model.catalog !== null && catalogProvider === undefined && props.selectedModels === undefined;
  // Settings can enable a provider when the catalog lists any; with none, there is nothing to set up.
  const setupAvailable = noProvider && enabledProviders(model.catalog).length > 0;
  const runtimeMode = effectiveRuntimeMode(model, props);
  const sendBlock = sendBlockReason(model, props, reattachCount, keysBlock);
  // apps/web: the environment's connection is down, so nothing can be sent.
  const environmentUnavailable = model.notices.connection !== null;
  // apps/web holds a send while its images are prepared.
  const held = model.sendAfterUpload && model.uploading > 0;
  const showResume =
    props.canResume === true && !hasContent && model.uploading === 0 && model.replacing === null;
  const canSend =
    (hasContent || showResume) &&
    !props.isSending &&
    !held &&
    !environmentUnavailable &&
    sendBlock === null;
  const editingQueued = model.replacing !== null;
  const stopWaiting = model.stopPhase === "pending" || model.stopPhase === "timedOut";
  // apps/web: Stop takes Send's place while a turn can be stopped and there is nothing to send.
  const stopReplacesSend = (props.isRunning || stopWaiting) && !hasContent && !editingQueued;
  const followUpBehavior = model.settings.followUpBehavior;
  const queuing =
    props.isRunning &&
    !editingQueued &&
    dispatchModeFor({ running: true, alternate: model.alternateHeld, followUpBehavior }) ===
      "queue";
  const mod = MOD_LABEL;
  const alternateShortcut = shortcutLabelForCommand("composer.sendAlternate", {
    keybindings: model.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
    context: {
      composerFocus: true,
      draftThreadRoute: props.threadId === undefined,
      turnRunning: true,
    },
  });
  const compactTokens =
    props.compactBeforeSendTokens !== undefined && canSendDirectly(props)
      ? formatContextWindowTokens(props.compactBeforeSendTokens, localeOf(m))
      : null;
  const compactShown = compactTokens !== null && !props.isRunning && !editingQueued;
  const dictationShortcut =
    model.keybindings === null
      ? DICTATION_SHORTCUT
      : shortcutLabelForCommand("composer.dictation", { keybindings: model.keybindings });
  // apps/web's micDisabled: a choice-only or answered question takes no dictation, but a mic
  // whose machine is out of reach still explains on a press.
  const voiceBlocked = asking && !questionTyping && model.voiceDisconnected === null;
  const compactsBeforeSend = compactTokens !== null && !model.keepFullHistory;
  const sendBusy = props.isSending || held;
  // apps/web paints the send button with the stage's artwork when the sidebar shows one.
  const stage =
    model.catalog === null
      ? null
      : resolveStageVariant(
          resolveStageLabel(model.catalog.serverVersion),
          model.settings.identificationMode,
        );
  const sendLabel = showResume
    ? m(msg("Resume thread"))
    : editingQueued
      ? m(msg("Update queued message"))
      : compactsBeforeSend
        ? m(msg("Compact and send"))
        : queuing
          ? m(msg("Queue message"))
          : props.isRunning
            ? m(msg("Steer message"))
            : m(msg("Submit message"));
  const sendStatus = environmentUnavailable
    ? m(msg("Environment disconnected"))
    : held
      ? m(msg("Sending when ready"))
      : sendBlock
        ? m(sendBlock)
        : props.isSending
          ? editingQueued
            ? m(msg("Updating queued message"))
            : m(msg("Submitting message"))
          : null;
  // apps/web names the alternate of the user's default, whichever modifier is held.
  const dispatchTitle =
    dispatchModeFor({ running: true, alternate: true, followUpBehavior }) === "queue"
      ? alternateShortcut
        ? m(
            msg`Click to steer, ${{ modifier: mod }}-click or ${{ shortcut: alternateShortcut }} to queue`,
          )
        : m(msg`Click to steer, ${{ modifier: mod }}-click to queue`)
      : alternateShortcut
        ? m(
            msg`Click to queue, ${{ modifier: mod }}-click or ${{ shortcut: alternateShortcut }} to steer`,
          )
        : m(msg`Click to queue, ${{ modifier: mod }}-click to steer`);
  const sendTitle =
    sendStatus ??
    (compactsBeforeSend
      ? m(msg`Summarize ${{ tokens: compactTokens }} tokens of history, then send`)
      : props.isRunning && !editingQueued
        ? dispatchTitle
        : sendLabel);
  const stopButton = StopButton(
    h,
    m,
    model.stopPhase === "pending",
    stopShortcutLabel(model, props),
  );
  // apps/web: a first-use model download on this computer reports beside the mic.
  const setup = model.voiceSetup;
  const voiceDownload =
    setup !== null && setup.inline && setup.downloading && setup.model !== null
      ? { downloaded: setup.model.downloaded, total: setup.model.size }
      : null;
  const micShown = model.voice !== "unavailable" || voiceDownload !== null;
  const micVoice = model.voiceTarget === "prompt" ? model.voice : "idle";
  const voiceNotice = DictationNotice(h, {
    voice: micVoice,
    error: model.voiceTarget === "prompt" ? model.voiceError : null,
    m,
    disabled: voiceBlocked,
    download: voiceDownload,
  });
  // apps/web's ComposerSpeechControls: the mic sits apart from Send and Stop, its status
  // floating above the actions, so no dictation state moves the footer.
  const mic = DictationControl(h, {
    voice: micVoice,
    error: model.voiceError,
    m,
    shortcut: dictationShortcut,
    // Another draft's recording dims this mic in place, so the footer keeps its width.
    disabled: voiceBlocked || model.voiceTarget !== "prompt" || model.voiceBusyElsewhere,
    // apps/web: as large as Send beside it; Stop reads as a secondary button.
    buttonClass: buttonClass({
      variant: micVoice === "recording" ? "secondary" : "ghost",
      size: "icon-pill",
    }),
    onStart: ComposerMessage.PressedVoice(),
    onStop: ComposerMessage.PressedFinishVoice(),
    onPrewarm: ComposerMessage.ReachedVoiceMic(),
    download: voiceDownload,
    rawAudio:
      model.voiceTarget === "prompt" &&
      (model.voiceRaw ||
        (model.voice !== "recording" &&
          model.voiceRawChoice === true &&
          acceptsAudio(model, props))),
  });
  const runtimeModes = compatibleRuntimeModes(catalogProvider?.supportedRuntimeModes);
  const runtimeModeReasons = runtimeModeReasonsOf(props, runtimeModes, runtimeModeLimits, m);
  const providers = model.catalog?.providers ?? [];
  const pickerProvider = pickerTabOf(model, props);
  // apps/web's ComposerControlsBar: the model picker, or the way to set a provider up.
  const leadingControl = noProvider
    ? h.button
        .key("provider-unavailable")
        .attr("type", "button")
        .attr("data-chat-provider-unavailable", "true")
        .attr("disabled", setupAvailable ? undefined : "")
        .class(COMPOSER_CONTROL, "shrink-0")
        .on(
          "click",
          ComposerMessage.PressedOpenProviderSetup({
            instanceId: enabledProviders(model.catalog)[0]?.instanceId,
          }),
        )
        .children(
          LucideIcon(h, CircleAlert, { size: 16 }).attr("class", "size-4"),
          setupAvailable ? m(msg("Open provider settings")) : m(msg("No provider available")),
        )
    : ModelPicker(h, {
        m,
        open: model.panel === "model",
        query: model.modelQuery,
        current: currentKey,
        currentLabel: modelName,
        triggerLabel: catalogModel
          ? triggerModelName(catalogModel, catalogProvider?.driver ?? "")
          : modelName,
        currentDriver: catalogProvider?.driver ?? props.provider,
        effort: describeEffort(descriptors, m, promptUltrathink, model.settings.effortDisplay),
        modelOptions: pickerOptions.options,
        unavailableModel: pickerOptions.unavailable,
        providers,
        pickerProvider,
        favorites: model.favorites,
        highlight: model.modelIndex,
        descriptors,
        runtimeMode,
        runtimeModes,
        runtimeModeReasons,
        permissionsOpen: model.pickerPermissionsOpen,
        expandedLegacy: model.expandedLegacy,
        expandedSubProviders: model.expandedSubProviders,
        multiSelect: props.selectedModels !== undefined,
        selectedModels: props.selectedModels ?? [],
        keybindings: model.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
        scanning: scanningWorkspace(model, props),
        lockedInstance: props.lockedProviderInstance ?? null,
        awaitsWorktree: props.providerSwitchAwaitsWorktree === true,
      });
  // apps/web's resolveComposerControlsOwnership: permissions hide while they match the default.
  const showPermissions =
    runtimeMode !== null &&
    runtimeMode !== model.defaultRuntimeMode &&
    props.permissionsInStrip !== true;
  if (resting) {
    return Tooltip.Provider(h, {
      key: "footer-tips",
      props: {},
      view: () =>
        h.div.class("relative h-8").children(
          h.div.class("absolute inset-x-4 bottom-2 min-w-0").children(
            h.div
              .attr("data-chat-composer-resting-controls", "true")
              .class(
                "relative flex w-max min-w-0 max-w-full items-center gap-1 text-muted-foreground/70 [&_button]:text-xs!",
              )
              .onMount(permissionsFit("parent"))
              // apps/web's isInsideRestingComposerControlScope: focus here, or in a menu opened
              // from here, leaves the composer resting. The innermost handler takes the event.
              .on("focusin", () => undefined)
              .on("focusout", () => undefined)
              .children(
                leadingControl,
                !noProvider &&
                  showPermissions &&
                  runtimeMode !== null && [
                    // apps/web moves the chip into an overflow menu when the row runs out of room.
                    PermissionsSlot(h, "chip", !model.permissionsOverflow).children(
                      PermissionsChip(h, {
                        m,
                        open: model.panel === "runtime",
                        mode: runtimeMode,
                        modes: runtimeModes,
                        reasons: runtimeModeReasons,
                        iconOnly: true,
                        emphasized: true,
                      }),
                    ),
                    PermissionsSlot(h, "overflow", model.permissionsOverflow).children(
                      PermissionsChip(h, {
                        m,
                        open: model.panel === "overflow",
                        mode: runtimeMode,
                        modes: runtimeModes,
                        reasons: runtimeModeReasons,
                        overflow: true,
                      }),
                    ),
                  ],
              ),
          ),
        ),
    });
  }
  return Tooltip.Provider(h, {
    key: "footer-tips",
    props: {},
    view: () =>
      h.div
        .attr("data-chat-composer-footer", "true")
        .class("flex min-w-0 flex-nowrap items-center px-2 pb-2")
        .children(
          // apps/web hides Attach when the server takes no uploads, or the question takes no files.
          (!asking || questionFiles) &&
            fileAttachmentStagingLimit(
              model.catalog === null ? undefined : model.catalog.fileAttachmentMaxBytes,
            ) !== null &&
            // apps/web drops Attach while a send waits on the transcript.
            !frozenForVoiceSend(model) &&
            h.div.class("me-2").children(AttachButton(h, model, m, secretAddable)),
          pendingKeyCount > 0 &&
            Button(h, {
              type: "button",
              size: "xs",
              disabled: secureKeysDisabled,
              onPress: ComposerMessage.PressedSecureKeys(),
            }).children(
              pendingKeyCount === 1
                ? m(msg("Secure key"))
                : m(msg`Secure all (${{ count: pendingKeyCount }})`),
            ),
          h.div
            .attr("data-chat-composer-actions", "right")
            .class("relative flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-2")
            .children(
              h.div
                .attr("data-chat-composer-controls", "footer")
                .class("relative flex min-w-0 flex-1 items-center justify-end gap-0.5")
                .onMount(permissionsFit("self"))
                .children(
                  leadingControl,
                  showPermissions &&
                    runtimeMode !== null &&
                    // apps/web moves the chip into an overflow menu when the footer runs out of room.
                    PermissionsSlot(h, "chip", !model.permissionsOverflow).children(
                      PermissionsChip(h, {
                        m,
                        open: model.panel === "runtime",
                        mode: runtimeMode,
                        modes: runtimeModes,
                        reasons: runtimeModeReasons,
                        compact: model.permissionsCompact,
                      }),
                    ),
                  showPermissions &&
                    runtimeMode !== null &&
                    PermissionsSlot(h, "overflow", model.permissionsOverflow).children(
                      PermissionsChip(h, {
                        m,
                        open: model.panel === "overflow",
                        mode: runtimeMode,
                        modes: runtimeModes,
                        reasons: runtimeModeReasons,
                        overflow: true,
                      }),
                    ),
                ),
              h.div
                .attr("data-chat-composer-compact-send", compactShown ? "true" : undefined)
                .class(compactShown ? "flex items-center gap-2" : "contents")
                .children(
                  compactShown &&
                    WithTooltip(h, {
                      id: "compact",
                      label: [
                        h.div
                          .key("state")
                          .children(
                            model.keepFullHistory
                              ? m(msg`Next send keeps all ${{ tokens: compactTokens }} tokens.`)
                              : m(
                                  msg`Next send compacts ${{ tokens: compactTokens }} tokens first.`,
                                ),
                          ),
                        h.div
                          .key("hint")
                          .children(
                            model.keepFullHistory
                              ? m(msg("Click to compact first"))
                              : m(msg("Click to keep full history")),
                          ),
                      ],
                      element: h.button
                        .attr("type", "button")
                        .attr(
                          "aria-label",
                          m(
                            msg`Compact ${{ tokens: compactTokens }} tokens of history before sending`,
                          ),
                        )
                        .attr("aria-pressed", model.keepFullHistory ? "false" : "true")
                        .class(COMPACT_TOGGLE)
                        .on("click", ComposerMessage.ToggledKeepFullHistory())
                        .children(
                          LucideIcon(h, Minimize2, { size: 16 }),
                          h.span.class("@max-[480px]/composer-surface:hidden").children(
                            model.keepFullHistory
                              ? m(
                                  msg({
                                    context: "keep full history instead of compacting",
                                  })`Keep`,
                                )
                              : m(
                                  msg({
                                    context: "verb, compact history before sending",
                                  })`Compact`,
                                ),
                          ),
                          h.span.class("text-muted-foreground").children(compactTokens),
                        ),
                    }),
                  micShown && [voiceNotice, mic],
                  asking
                    ? [
                        questionIndex > 0 &&
                          Button(h, {
                            size: "icon-sm",
                            variant: "outline",
                            disabled: answering,
                            onPress: ComposerMessage.PressedPreviousQuestion(),
                          })
                            .key("previous-question")
                            .attr("aria-label", m(msg("Previous question")))
                            .children(LucideIcon(h, ChevronLeft, { size: 14 })),
                        // apps/web's compact pending action: the composer is narrower than its
                        // 780px wide-actions breakpoint.
                        h.button
                          .key("answer-question")
                          .attr("type", "button")
                          .attr("disabled", questionReady && !answering ? undefined : "")
                          .class(MESSAGE_ACTION_PILL, "h-8 px-3 sm:h-7")
                          .on(
                            "click",
                            ComposerMessage.PressedSend({ alternate: false, press: null }),
                          )
                          .children(
                            answering
                              ? m(msg("Submitting..."))
                              : lastQuestion
                                ? m(msg({ context: "verb, submits answers" })`Submit`)
                                : m(
                                    msg({ context: "button that goes to the next question" })`Next`,
                                  ),
                          ),
                        (props.isRunning || stopWaiting) && stopButton,
                      ]
                    : stopReplacesSend
                      ? stopButton
                      : WithTooltip(h, {
                          id: "send",
                          label: sendTitle,
                          element: h.button
                            .attr("type", "button")
                            .attr("data-slot", "button")
                            .attr("aria-label", sendStatus ?? sendLabel)
                            .attr("disabled", canSend ? undefined : "")
                            .attr("aria-busy", sendBusy ? "true" : undefined)
                            .class(
                              "relative isolate flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:scale-105 active:inset-shadow-[0_1px_rgb(0_0_0/8%)] active:shadow-none disabled:pointer-events-none disabled:shadow-none disabled:hover:scale-100 sm:h-8 sm:w-8 [&_svg]:pointer-events-none",
                              stage !== null
                                ? "bg-transparent text-white enabled:shadow-black/24 enabled:hover:brightness-110 disabled:opacity-64"
                                : "bg-message-action text-message-action-foreground enabled:shadow-message-action/24 hover:bg-message-action-hover disabled:bg-foreground/12 disabled:text-muted-foreground",
                            )
                            // The held modifier names the button, so a click does what it says.
                            .on("click", (click) =>
                              ComposerMessage.PressedSend({
                                alternate: alternateModifierOf(click) || model.alternateHeld,
                                press: pointerPress(click),
                              }),
                            )
                            .children(
                              stage !== null &&
                                h.span
                                  .attr("aria-hidden", "true")
                                  .class("pointer-events-none absolute inset-0 -z-10")
                                  .children(StageBackdrop(h, stage)),
                              sendBusy
                                ? Spinner(h, { size: 14, resolve: m }).attr("aria-hidden", "true")
                                : showResume
                                  ? LucideIcon(h, Play, { size: 16 }).attr(
                                      "class",
                                      "size-4 fill-current",
                                    )
                                  : editingQueued
                                    ? LucideIcon(h, Check, { size: 16 })
                                    : queuing
                                      ? LucideIcon(h, ListPlus, { size: 16 })
                                      : props.isRunning
                                        ? LucideIcon(h, CornerUpRight, { size: 16 })
                                        : SendArrow(h),
                            ),
                        }),
                  // Keeps the clicked target at the right edge if typing changes the action.
                  !asking && !stopReplacesSend && stopWaiting && stopButton,
                ),
            ),
        ),
  });
}

const TILE_BUTTON =
  "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground";

/**
 * apps/web's ComposerAttachmentStrip: image tiles open the lightbox, file rows name their type
 * and size, and a staged file shows its upload or, failed, Retry with the reason.
 */
function AttachmentRow(
  h: Html.H<ComposerMessage>,
  model: ComposerView,
  props: ComposerProps,
  m: Messages,
  /** The draft's uploads in the page's queue, for their progress. */
  uploads: QueuedAttachmentUploadStates,
) {
  // apps/web's ComposerAttachmentUploadProgress: the whole percent sent so far.
  const percentOf = (entry: PendingAttachment) => {
    const state = uploads[entry.id];
    return state?.status === "uploading" ? `${wholeUploadPercent(state.progress)}%` : null;
  };
  const isVideo = (name: string, mimeType: string) => videoMimeType({ name, mimeType }) !== null;
  // apps/web's composerOtherFilesForPresentation: a file the prompt shows inline has no tile.
  const inline = new Set<string>(
    collectComposerContextReferences(model.draft).map((reference) => reference.contextId),
  );
  const attachments = model.attachments.filter(
    (attachment) =>
      model.screenshots[attachment.id] === undefined &&
      (attachment.type === "image" ||
        isVideo(attachment.name, attachment.mimeType) ||
        !inline.has(attachmentContextId(attachment))),
  );
  const pending = model.pending.filter(
    (entry) =>
      entry.annotation === null &&
      (entry.type === "image" ||
        isVideo(entry.file.name, entry.file.type) ||
        !entry.replaces.some((id) => inline.has(id))),
  );
  if (attachments.length === 0 && pending.length === 0 && model.snapShotLandings.length === 0) {
    return null;
  }
  const remove = (label: string, message: ComposerMessage) =>
    h.button
      .attr("type", "button")
      .attr("aria-label", label)
      .class(TILE_BUTTON)
      .on("click", message)
      .children(LucideIcon(h, X, { size: 12 }));
  // apps/web's remove on an image tile: always shown, dark over the image. Its touch target would
  // cover a small tile, so a tap there opens the picture instead.
  const removeMedia = (label: string, message: ComposerMessage) =>
    Button(h, { variant: "media-close", size: "icon-xs", onPress: message })
      .class("pointer-events-auto pointer-coarse:after:hidden")
      .attr("aria-label", label)
      .children(LucideIcon(h, X, { size: 14 }));
  const fileRow = (
    key: string,
    name: string,
    sizeBytes: number,
    status: View.Children<ComposerMessage, never>,
    removeButton: View.Content<ComposerMessage, never>,
    /** What shows in place of the size, such as an upload's progress. */
    sizeText?: string | null,
  ) => {
    const open = ComposerMessage.PressedAttachmentFile({ id: key });
    const style = fileTypeIconStyle(name, 14);
    return h.span
      .key(key)
      .class(
        "inline-flex h-8 max-w-60 items-center gap-1.5 rounded-lg border border-border bg-background ps-2 pe-1 text-xs text-foreground",
      )
      .children(
        style !== null
          ? h.span.attr("aria-hidden", "true").attr("style", style).class("inline-block shrink-0")
          : LucideIcon(h, FileIcon, { size: 14 }).attr(
              "class",
              "pointer-events-none size-3.5 shrink-0 text-[#24a0dd]",
            ),
        h.button
          .attr("type", "button")
          .class(
            "min-w-0 cursor-pointer truncate text-start hover:underline focus-visible:outline-2",
          )
          .attr("dir", textDirection(name))
          .on("click", open)
          .children(name),
        h.span
          .class("shrink-0 text-muted-foreground tabular-nums")
          .children(sizeText ?? formatAttachmentSize(sizeBytes, m, localeOf(m))),
        ...status,
        removeButton,
      );
  };
  const imageTile = (
    key: string,
    name: string,
    src: string | null,
    open: ComposerMessage | null,
    overlay: View.Children<ComposerMessage, never>,
    removeButton: View.Content<ComposerMessage, never>,
  ) =>
    h.div
      .key(key)
      .class("group relative size-16 overflow-hidden rounded-lg border border-border bg-background")
      .children(
        src === null
          ? h.span
              .class("flex size-full items-center justify-center text-muted-foreground")
              .children(LucideIcon(h, ImageIcon, { size: 16 }))
          : open === null
            ? h.img.attr("src", src).attr("alt", name).class("size-full object-cover")
            : h.button
                .attr("type", "button")
                .attr("aria-label", m(msg`Preview ${{ name }}`))
                .class("block size-full cursor-zoom-in")
                .on("click", open)
                .children(h.img.attr("src", src).attr("alt", name).class("size-full object-cover")),
        ...overlay,
        h.span.class("pointer-events-none absolute right-1 top-1 flex").children(removeButton),
      );
  // apps/web's video tile: the first frame under a play button, which opens the player.
  const videoTile = (
    key: string,
    name: string,
    src: string | null,
    overlay: View.Children<ComposerMessage, never>,
    removeButton: View.Content<ComposerMessage, never>,
  ) =>
    h.div
      .key(key)
      .class("relative size-16 shrink-0 overflow-hidden rounded-lg border border-border bg-black")
      .children(
        h.button
          .attr("type", "button")
          .attr("aria-label", m(msg`Play ${{ name }}`))
          .class(
            "flex size-full cursor-zoom-in flex-col items-center justify-center gap-1 px-1 text-white",
          )
          .on("click", ComposerMessage.PressedAttachmentFile({ id: key }))
          .children(
            src !== null &&
              h.video
                .key("thumbnail")
                .attr("src", `${src}#t=0.001`)
                .attr("muted", "")
                .attr("playsinline", "")
                .attr("preload", "metadata")
                .attr("aria-hidden", "true")
                .class("pointer-events-none absolute inset-0 size-full object-cover"),
            src !== null &&
              h.span
                .key("shade")
                .class(
                  "pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-black/10",
                ),
            LucideIcon(h, Play, { size: 16 }).attr(
              "class",
              "pointer-events-none relative z-10 size-4 fill-current drop-shadow-md",
            ),
          ),
        ...overlay,
        h.span.class("absolute right-1 top-1 rounded-full bg-background/80").children(removeButton),
      );
  // apps/web's SnapShotAttachmentFrame: a capture keeps its app and window details.
  const snapShotTile = (
    att: UploadedAttachment,
    source: SnapShotSource,
    src: string,
    removeButton: View.Content<ComposerMessage, never>,
  ) =>
    h.div
      .key(att.id)
      .class(
        "group/attachment relative h-28 w-52 max-w-full shrink-0 overflow-hidden rounded-lg border border-border/80 bg-background",
      )
      .children(
        h.button
          .attr("type", "button")
          .attr("aria-label", m(msg`Preview ${{ name: att.name }}`))
          .class("block size-full cursor-zoom-in")
          .on("click", ComposerMessage.PressedAttachmentImage({ id: att.id }))
          .children(h.img.attr("src", src).attr("alt", att.name).class("size-full object-cover")),
        SnapShotDetails(h, {
          key: `snap-shot-${att.id}`,
          props: {
            source,
            url: src,
            record:
              attachmentContextRecords(attachmentReference(att), [att]).find(
                (record) => record.kind === "image",
              ) ?? null,
            environmentId: props.environmentId,
            ...(props.threadId === undefined ? {} : { threadId: props.threadId }),
          },
        }),
        h.span
          .class(
            "pointer-events-none absolute right-1 top-1 flex rounded-full bg-background/80 opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/attachment:opacity-100 group-focus-within/attachment:opacity-100",
          )
          .children(removeButton),
      );
  const pendingStatus = (entry: PendingAttachment, image: boolean) => {
    if (entry.status === "uploading") {
      const percent = percentOf(entry);
      // apps/web: an image reads "Preparing" until its bytes start going up, then its percent;
      // a file row shows the percent in place of its size.
      return image
        ? [
            h.span
              .key("uploading")
              .class(
                "pointer-events-none absolute inset-x-0 bottom-0 bg-background/85 px-1 text-center text-3xs text-foreground tabular-nums",
              )
              .children(
                percent ??
                  m(
                    msg({
                      context: "attachment status while an image is being processed",
                    })`Preparing`,
                  ),
              ),
          ]
        : [];
    }
    // apps/web: a file the limit doesn't take has no Retry; it blocks the send until removed.
    if (model.limitHeld.includes(entry.id)) return [];
    const retry = WithTooltip(h, {
      id: `retry-${entry.id}`,
      label: entry.error ?? m(msg("Upload failed")),
      element: image
        ? // apps/web's retry over a failed image: the dark overlay button.
          Button(h, {
            variant: "overlay",
            size: "icon-xs",
            onPress: ComposerMessage.PressedRetryAttachment({ id: entry.id }),
          })
            .attr("aria-label", m(msg`Retry upload for ${{ name: entry.file.name }}`))
            .class("absolute bottom-1 left-1")
            .children(LucideIcon(h, RefreshCw, { size: 14 }))
        : h.button
            .attr("type", "button")
            .attr("aria-label", m(msg`Retry upload for ${{ name: entry.file.name }}`))
            .class(`${TILE_BUTTON} text-destructive-foreground`)
            .on("click", ComposerMessage.PressedRetryAttachment({ id: entry.id }))
            .children(LucideIcon(h, RefreshCw, { size: 12 })),
    });
    return [retry];
  };
  return Tooltip.Provider(h, {
    key: "attachment-tips",
    props: {},
    view: () =>
      h.div
        .attr("aria-label", m(msg("Attachments")))
        .class("mb-3 flex flex-wrap gap-2")
        .children(
          attachments.map((att) => {
            const preview = model.previews[att.id];
            const removeButton = remove(
              m(msg`Remove ${{ name: att.name }}`),
              ComposerMessage.RemovedAttachment({ id: att.id }),
            );
            const source = att.type === "image" ? snapShotSourceOf(att) : undefined;
            if (att.type === "image" && source !== undefined && preview !== undefined) {
              return snapShotTile(att, source, preview, removeButton);
            }
            return att.type === "image"
              ? imageTile(
                  att.id,
                  att.name,
                  preview ?? null,
                  preview === undefined
                    ? null
                    : ComposerMessage.PressedAttachmentImage({ id: att.id }),
                  [],
                  removeMedia(
                    m(msg`Remove ${{ name: att.name }}`),
                    ComposerMessage.RemovedAttachment({ id: att.id }),
                  ),
                )
              : isVideo(att.name, att.mimeType)
                ? videoTile(att.id, att.name, preview ?? null, [], removeButton)
                : fileRow(att.id, att.name, att.sizeBytes, [], removeButton);
          }),
          pending.map((entry) => {
            const removeButton = remove(
              m(msg`Remove ${{ name: entry.file.name }}`),
              ComposerMessage.RemovedPendingAttachment({ id: entry.id }),
            );
            const status = [
              ...pendingStatus(
                entry,
                entry.type === "image" || isVideo(entry.file.name, entry.file.type),
              ),
              // apps/web's warning when the draft can't keep an image's bytes.
              ...(entry.type === "image" && entry.notSaved
                ? [
                    WithTooltip(h, {
                      id: `not-saved-${entry.id}`,
                      label: m(
                        msg(
                          "Draft attachment could not be saved locally and may be lost on navigation.",
                        ),
                      ),
                      element: h.button
                        .attr("type", "button")
                        .attr("aria-label", m(msg("Draft attachment may not persist")))
                        .class(
                          "absolute left-1 top-1 inline-flex items-center justify-center rounded bg-background/85 p-0.5 text-warning-foreground",
                        )
                        .children(LucideIcon(h, CircleAlert, { size: 12 })),
                    }),
                  ]
                : []),
            ];
            return entry.type === "image"
              ? imageTile(
                  entry.id,
                  entry.file.name,
                  entry.previewUrl,
                  entry.previewUrl === null
                    ? null
                    : ComposerMessage.PressedAttachmentFile({ id: entry.id }),
                  status,
                  removeMedia(
                    m(msg`Remove ${{ name: entry.file.name }}`),
                    ComposerMessage.RemovedPendingAttachment({ id: entry.id }),
                  ),
                )
              : isVideo(entry.file.name, entry.file.type)
                ? videoTile(entry.id, entry.file.name, entry.previewUrl, status, removeButton)
                : fileRow(
                    entry.id,
                    entry.file.name,
                    entry.file.size,
                    status,
                    removeButton,
                    percentOf(entry),
                  );
          }),
          model.snapShotLandings.map((landing) =>
            h.div
              .key(`snap-shot-${landing.id}`)
              .attr("aria-hidden", "true")
              .class(
                `relative size-16 overflow-hidden rounded-lg border border-border bg-background${landing.previewUrl === null ? " invisible" : ""}`,
              )
              .onMount(LandSnapShot({ id: landing.id }))
              .children(
                landing.previewUrl !== null &&
                  h.img
                    .attr("src", landing.previewUrl)
                    .attr("alt", "")
                    .class("size-full object-cover"),
              ),
          ),
        ),
  });
}

/**
 * apps/web's attachment tiles while a question is open: the files given to its answer, apart from
 * the thread's draft, each with its upload's state and, failed, Retry with the reason.
 */
function QuestionAttachmentRow(
  h: Html.H<ComposerMessage>,
  model: Pick<ComposerView, "questionAttachments" | "limitHeld">,
  progress: QuestionProgress,
  answering: boolean,
  m: Messages,
) {
  const entries = model.questionAttachments.filter(
    (entry) =>
      entry.requestId === progress.pending.requestId && entry.questionId === progress.question.id,
  );
  if (entries.length === 0) return null;
  const tile = (entry: QuestionAttachment) => {
    const name = entry.file.name;
    const remove = h.button
      .attr("type", "button")
      .attr("aria-label", m(msg`Remove ${{ name }}`))
      .attr("disabled", answering ? "" : undefined)
      .class(TILE_BUTTON)
      .on("click", ComposerMessage.RemovedQuestionAttachment({ id: entry.id }))
      .children(LucideIcon(h, X, { size: 12 }));
    const status =
      entry.status === "uploading"
        ? Spinner(h, { size: 10, resolve: m }).key("uploading")
        : entry.status === "failed" &&
            entry.reattach === undefined &&
            !model.limitHeld.includes(entry.id)
          ? WithTooltip(h, {
              id: `retry-${entry.id}`,
              label: entry.error ?? m(msg("Upload failed")),
              element: h.button
                .attr("type", "button")
                .attr("aria-label", m(msg`Retry upload for ${{ name }}`))
                .class(`${TILE_BUTTON} text-destructive-foreground`)
                .on("click", ComposerMessage.PressedRetryQuestionAttachment({ id: entry.id }))
                .children(LucideIcon(h, RefreshCw, { size: 12 })),
            })
          : null;
    if (entry.type === "image") {
      return h.div
        .key(entry.id)
        .class("relative size-16 overflow-hidden rounded-lg border border-border bg-background")
        .children(
          entry.previewUrl === null
            ? h.span
                .class("flex size-full items-center justify-center text-muted-foreground")
                .children(LucideIcon(h, ImageIcon, { size: 16 }))
            : h.img.attr("src", entry.previewUrl).attr("alt", name).class("size-full object-cover"),
          h.span
            .class("absolute right-1 top-1 flex items-center gap-1 rounded bg-background/85")
            .children(status, remove),
        );
    }
    const style = fileTypeIconStyle(name, 14);
    return h.span
      .key(entry.id)
      .class(
        "inline-flex h-8 max-w-60 items-center gap-1.5 rounded-lg border border-border bg-background ps-2 pe-1 text-xs text-foreground",
      )
      .children(
        style !== null
          ? h.span.attr("aria-hidden", "true").attr("style", style).class("inline-block shrink-0")
          : LucideIcon(h, FileIcon, { size: 14 }).attr(
              "class",
              "pointer-events-none size-3.5 shrink-0 text-[#24a0dd]",
            ),
        h.span.class("min-w-0 truncate").children(name),
        h.span
          .class("shrink-0 text-muted-foreground tabular-nums")
          .children(
            formatAttachmentSize(entry.uploaded?.sizeBytes ?? entry.file.size, m, localeOf(m)),
          ),
        status,
        remove,
      );
  };
  return Tooltip.Provider(h, {
    key: "question-attachment-tips",
    props: {},
    view: () =>
      h.div
        .attr("aria-label", m(msg("Attachments")))
        .class("mb-3 flex flex-wrap gap-2")
        .children(entries.map(tile)),
  });
}

/** apps/web's ComposerQueuedAttachmentRow: the edited queued message's own attachments. */
function ReplacedAttachmentRow(h: Html.H<ComposerMessage>, model: ComposerView, m: Messages) {
  const existing = model.replacing?.existing ?? [];
  if (existing.length === 0) return null;
  const previews = model.replacing?.existingPreviews ?? {};
  return h.div
    .key("replaced-attachments")
    .attr("aria-label", m(msg("Queued message attachments")))
    .class("mb-3 flex flex-wrap gap-2")
    .children(
      existing.map((attachment) => {
        const url = previews[attachment.id];
        const seconds = attachment.type === "file" ? voiceMessageDuration(attachment) : null;
        // apps/web plays a queued voice note in place, with its own discard.
        if (seconds !== null) {
          return AttachmentImage(h, {
            key: attachment.id,
            props: {
              attachmentId: attachment.id,
              name: attachment.name,
              sizeBytes: attachment.sizeBytes,
              guestShareId: null,
              media: "audio",
              voice: { seconds, variant: "draft" },
            },
            onEmit: (event) =>
              event._tag === "RequestedOpen"
                ? ComposerMessage.PressedAttachmentFile({ id: attachment.id })
                : ComposerMessage.RemovedReplacedAttachment({ id: attachment.id }),
          });
        }
        return h.div
          .key(attachment.id)
          .class(
            "relative size-16 overflow-hidden rounded-lg border border-border/80 bg-background",
          )
          .children(
            attachment.type === "image" && url !== undefined
              ? h.button
                  .attr("type", "button")
                  .attr("aria-label", m(msg`Preview ${{ name: attachment.name }}`))
                  .class("block size-full cursor-zoom-in")
                  .on("click", ComposerMessage.PressedAttachmentImage({ id: attachment.id }))
                  .children(
                    h.img
                      .attr("src", url)
                      .attr("alt", attachment.name)
                      .class("size-full object-cover"),
                  )
              : h.button
                  .attr("type", "button")
                  .class(
                    "flex size-full cursor-pointer items-center justify-center px-1 text-center text-3xs text-muted-foreground",
                  )
                  .on("click", ComposerMessage.PressedAttachmentFile({ id: attachment.id }))
                  .children(attachment.name),
            h.span.class("absolute right-1 top-1 rounded-full bg-background/80").children(
              h.button
                .attr("type", "button")
                .attr("aria-label", m(msg`Remove ${{ name: attachment.name }}`))
                .class(TILE_BUTTON)
                .on("click", ComposerMessage.RemovedReplacedAttachment({ id: attachment.id }))
                .children(LucideIcon(h, X, { size: 12 })),
            ),
          );
      }),
    );
}

/**
 * apps/web's ComposerFilePreviewDialog: a staged file in the shared attachment preview, with
 * Remove; one not uploaded yet reads from its local copy.
 */
function AttachmentPreviewDialog(
  h: Html.H<ComposerMessage>,
  model: ComposerView,
  props: ComposerProps,
  m: Messages,
) {
  const id = model.previewing;
  if (id === null) return null;
  const pending = model.pending.find((entry) => entry.id === id);
  const replaced = model.replacing?.existing?.find((attachment) => attachment.id === id);
  const attachment = model.attachments.find((candidate) => candidate.id === id) ?? replaced;
  const target =
    pending !== undefined
      ? {
          attachmentId: pending.uploaded?.id ?? pending.id,
          name: pending.file.name,
          mimeType: pending.file.type || "application/octet-stream",
          sizeBytes: pending.file.size,
        }
      : attachment !== undefined
        ? {
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          }
        : null;
  if (target === null) return null;
  const local = pending?.previewUrl ?? model.previews[id];
  const remove =
    pending !== undefined
      ? ComposerMessage.RemovedPendingAttachment({ id })
      : replaced !== undefined
        ? ComposerMessage.RemovedReplacedAttachment({ id: replaced.id })
        : attachment !== undefined
          ? ComposerMessage.RemovedAttachment({ id: attachment.id })
          : ComposerMessage.ClosedAttachmentPreview();
  const theme = composerTheme(props);
  return Dialog.Root(h, {
    key: `attachment-preview-${id}`,
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => ComposerMessage.ClosedAttachmentPreview() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "4xl",
        showClose: false,
        resolve: m,
        children: [
          h.div.class("sr-only").children(Dialog.Title(h, dialog).children(target.name)),
          h.div
            .attr("id", COMPOSER_FILE_PREVIEW_DIALOG_ID)
            .class("flex h-[min(85vh,52rem)] min-h-0 flex-col overflow-hidden")
            // apps/web: the app's Find key searches a previewed text file, as a chat link's does.
            .onMount(
              PassFindToCode({
                keybindings: model.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
              }),
            )
            .children(
              AttachmentPreview(h, {
                key: id,
                fallback: () => h.div.class("min-h-0 flex-1"),
                props: {
                  attachment: target,
                  ...(props.environmentId === undefined
                    ? {}
                    : { environmentId: props.environmentId }),
                  theme,
                  origin: m(
                    msg({ context: "where an attachment comes from: the unsent message" })`Draft`,
                  ),
                  removable: true,
                  closable: true,
                  ...(local !== undefined && local.startsWith("blob:") ? { localUrl: local } : {}),
                },
                onEmit: (event) =>
                  event._tag === "RequestedRemove"
                    ? remove
                    : ComposerMessage.ClosedAttachmentPreview(),
              }),
            ),
        ],
      }),
  });
}

// The previewer brings the file viewers, so it loads with the first staged file opened.
const AttachmentPreview = Component.lazy("ComposerAttachmentPreview", () =>
  import("./files/AttachmentPreview.ts").then((module) => module.AttachmentPreview),
);

// Marked once: `msg` encodes its message on every call, and the view runs on every keystroke.
const PROMPT_LABEL = msg({ context: "noun, label of the message input" })`Message`;
// Switching threads lands focus on the prompt, so its label names the thread.
const promptLabelOf = (title: string | undefined) =>
  title === undefined ? PROMPT_LABEL : msg`Message ${{ title }}`;

const listboxLabelOf = (kind: string | undefined) =>
  kind === "path"
    ? msg("Files and folders")
    : kind === "pull-request"
      ? msg("Pull requests")
      : kind === "skill"
        ? msg("Skills")
        : msg("Commands");

// The composer's subscriptions run on every update; these streams take nothing from it.
const stashMessages = Stream.unwrap(
  Effect.map(ComposerApi.ComposerApi, (api) =>
    api.stash.pipe(Stream.map((entries) => ComposerMessage.StoredStash({ entries: [...entries] }))),
  ),
);
/**
 * apps/web reads the device's voice choice, and its environment's connection, capabilities and
 * scopes, reactively: the mics follow each change. The readiness is shared, so a kept-alive
 * composer adds no request.
 */
// Unfiltered: while a new choice's environment hasn't answered the mic reads as unavailable.
const voiceDestinationChanges = Stream.unwrap(
  Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
    Stream.zipLatest(core.voiceReadiness, core.voiceEnvironments).pipe(
      Stream.map(([readiness, environments]) => {
        const disconnected = disconnectedVoiceLabel(readiness, environments);
        return ComposerMessage.ChangedVoiceDestination({
          available: disconnected !== null || composerVoiceAvailable(readiness, environments),
          noDestination: readiness.destination === "unset",
          disconnected,
        });
      }),
    ),
  ),
);

/** apps/web's capture onError: the running recording failing on its own. */
const voiceInterruptions = Stream.unwrap(
  Effect.map(ComposerApi.ComposerApi, (api) =>
    api.voice.interruptions.pipe(Stream.map((code) => ComposerMessage.InterruptedVoice({ code }))),
  ),
);

const voiceRawChoiceChanges = Stream.unwrap(
  Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
    core.devicePreferences.pipe(
      Stream.map((preferences) => preferences.voiceRawAudio),
      Stream.changes,
      Stream.map((choice) => ComposerMessage.ChangedVoiceRawChoice({ choice })),
    ),
  ),
);

/** apps/web polls the catalog each second while the setup dialog downloads a model. */
const voiceModelProgress = (modelId: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const environmentId = yield* localVoiceEnvironment(yield* SettingsCoreApi.SettingsCoreApi);
      return environmentId === null
        ? Stream.empty
        : Stream.tick("1 second").pipe(
            Stream.mapEffect(() =>
              api.voice.models(environmentId, false).pipe(
                Effect.map(({ models }) => models.find((model) => model.id === modelId) ?? null),
                Effect.orElseSucceed(() => null),
              ),
            ),
            Stream.filter((model): model is EnvironmentSpeechModel => model !== null),
            Stream.map((model) =>
              ComposerMessage.ReceivedVoiceModelProgress({
                downloaded: model.downloaded ?? null,
                verifying: model.state === "verifying",
              }),
            ),
          );
    }),
  );

const microphoneChanges = Stream.unwrap(
  Effect.map(Microphone.Microphone, (microphone) =>
    microphone.changes.pipe(Stream.map(() => ComposerMessage.PressedRefreshVoiceMicrophones())),
  ),
);

/**
 * apps/web's freezesEditor: a send waiting on the transcript locks the draft it will send, so
 * its menus stay shut and nothing new joins it.
 */
const frozenForVoiceSend = (model: Pick<ComposerModel, "voiceSend">) => model.voiceSend !== null;

const dictating = (model: Pick<ComposerModel, "voice">) =>
  model.voice === "starting" ||
  model.voice === "recording" ||
  model.voice === "transcribing" ||
  model.voice === "cleaning";
const snapShotMessages = (taker: SnapShots.SnapShotTaker) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const snapShots = yield* SnapShots.SnapShots;
      if (!snapShots.available) return Stream.empty;
      return core.clientSettings.pipe(
        Stream.map((settings) =>
          !settings.snapShotEnabled ? "off" : settings.snapShotAnimations ? "animated" : "on",
        ),
        Stream.changes,
        Stream.switchMap((mode) =>
          mode === "off"
            ? Stream.empty
            : snapShots.arrivals(taker).pipe(
                soundCaptures,
                Stream.filter(
                  (arrival) =>
                    arrival._tag !== "Started" ||
                    (mode === "animated" && !SnapShots.prefersReducedMotion()),
                ),
              ),
        ),
        Stream.map((arrival) => {
          switch (arrival._tag) {
            case "Started":
              return ComposerMessage.StartedSnapShot({ id: arrival.id });
            case "Captured":
              return ComposerMessage.ReceivedSnapShot({
                id: arrival.id,
                file: arrival.file,
                previewUrl:
                  typeof URL.createObjectURL === "function"
                    ? URL.createObjectURL(arrival.file)
                    : null,
                source: arrival.source,
              });
            case "Failed":
              return ComposerMessage.FailedSnapShot({
                id: arrival.id,
                message: arrival.message ?? "",
              });
          }
        }),
      );
    }),
  );

const NO_NOTICES: ComposerEnvironmentNotices = { connection: null, serverUpdate: null };

/** The composer's part of the client settings, made once per settings value. */
const settingsViews = new WeakMap<ClientSettings, Pick<ComposerData, "settings" | "favorites">>();
const settingsViewOf = (settings: ClientSettings) => {
  let view = settingsViews.get(settings);
  if (view === undefined) {
    view = {
      settings: {
        sendShortcut: settings.sendShortcut,
        followUpBehavior: settings.followUpBehavior,
        showSkillsInSlashMenu: settings.showSkillsInSlashMenu,
        identificationMode: settings.environmentIdentificationMode,
        microphones: microphoneOrder(settings),
        timestampFormat: settings.timestampFormat,
        voiceShortcutMode: settings.voiceShortcutMode,
        richText: settings.composerRichTextEnabled,
        effortDisplay: settings.effortDisplay,
        usageLimitsShowUsed: settings.usageLimitsShowUsed,
      },
      favorites: settings.favorites.map((fav) => ({ provider: fav.provider, model: fav.model })),
    };
    settingsViews.set(settings, view);
  }
  return view;
};
const DEFAULT_SETTINGS_VIEW: Pick<ComposerData, "settings" | "favorites"> = {
  settings: DEFAULT_COMPOSER_SETTINGS,
  favorites: [],
};

interface ComposerDataResults {
  readonly settings: AsyncResult.AsyncResult<ClientSettings, unknown>;
  readonly catalog: AsyncResult.AsyncResult<ComposerCatalog, unknown>;
  readonly homeConfig: AsyncResult.AsyncResult<ServerConfig, unknown>;
  readonly notices: AsyncResult.AsyncResult<ComposerEnvironmentNotices, unknown>;
  readonly serverConfig: AsyncResult.AsyncResult<ServerConfig, unknown>;
  readonly runtimeModeLimits: AsyncResult.AsyncResult<
    ReadonlyArray<ProviderRuntimeModeLimit>,
    unknown
  >;
}

/**
 * The Model with what the composer reads from its queries. Each part keeps its identity while
 * its query's value does, so the footer's `h.lazy` still skips a keystroke.
 */
const withData = (
  model: ComposerModel,
  queries: ComposerDataResults,
  props: Pick<ComposerProps, "environmentId" | "homeEnvironmentId">,
): ComposerView => ({
  ...model,
  ...Option.match(AsyncResult.value(queries.settings), {
    onNone: () => DEFAULT_SETTINGS_VIEW,
    onSome: settingsViewOf,
  }),
  catalog: Option.getOrNull(AsyncResult.value(queries.catalog)),
  // apps/web's primaryServerKeybindingsAtom: the home machine's keymap, read from the catalog
  // when the composer is on that machine.
  keybindings:
    props.homeEnvironmentId === undefined || props.homeEnvironmentId === props.environmentId
      ? (Option.getOrNull(AsyncResult.value(queries.catalog))?.keybindings ?? null)
      : Option.match(AsyncResult.value(queries.homeConfig), {
          onNone: () => null,
          onSome: (config) => config.keybindings,
        }),
  notices: Option.getOrElse(AsyncResult.value(queries.notices), () => NO_NOTICES),
});

const viewOf = ($: ComposerStep) => withData($.model, $.queries, $.props);

const defaultRuntimeModeMessages = Stream.unwrap(
  Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
    api.serverState.pipe(
      Stream.map((state) => state.settings.defaultRuntimeMode),
      Stream.filter((mode): mode is RuntimeModeValue => RuntimeMode.literals.includes(mode)),
      Stream.map((runtimeMode) => ComposerMessage.ReceivedDefaultRuntimeMode({ runtimeMode })),
      Stream.catch(() => Stream.empty),
    ),
  ),
);

// Helpers take the update's `$` and read the query results through it.
type ComposerStep = Component.Update<
  ComposerModel,
  ComposerMessage,
  ComposerEvents,
  ComposerProps
> & {
  readonly queries: ComposerDataResults;
  readonly reads: {
    readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
    readonly pendingKeys: PendingKeys;
    readonly feedback: ReadonlyArray<CodexFeedbackSubmission>;
    readonly uploads: QueuedAttachmentUploadStates;
    readonly heldFailures: ReadonlyArray<HeldSendFailure>;
    readonly i18n: { readonly locale: string };
  };
};

const ComposerDef = Html.component({
  name: "Composer",
  props: ComposerProps,
  model: ComposerModel,
  message: ComposerMessage,
  events: ComposerEvents,
  reads: {
    i18n: I18n,
    dismissedProviderStatus: DismissedProviderStatuses,
    codexCliDismissals: StoredCodexCliNoticeDismissals,
    now: AppClock,
    dismissedPromptSuggestions: DismissedPromptSuggestions,
    dismissedUpdateFailures: DismissedUpdateFailures,
    versionMismatchDismissals: StoredVersionMismatchDismissals,
    noticeUpdatesRunning: NoticeUpdatesRunning,
    // A draft without a thread has no feedback; "" is that empty member.
    feedback: {
      provider: CodexFeedbackSubmissions,
      select: (_model, props) => threadKeyOf(props),
    },
    // Sends that waited on uploads and failed, which come back into this draft.
    heldFailures: {
      provider: HeldSendFailures,
      select: (_model, props) => uploadOwner(props),
      onChange: (failures) =>
        failures.length > 0 ? ComposerMessage.ReceivedHeldSendFailures() : undefined,
    },
    // apps/web's pending file drops: files dropped on this thread's sidebar row.
    pendingDrops: {
      provider: PendingFileDrops,
      select: (_model, props) => storageKeyOf(props) ?? "",
      onChange: (files) =>
        files.length > 0 ? ComposerMessage.ReceivedPendingFileDrops() : undefined,
    },
    // apps/web's unsent answers: questions on this thread that closed without being answered.
    returnedQuestions: {
      provider: ReturnedQuestionAnswers,
      select: (_model, props) => storageKeyOf(props) ?? "",
      onChange: (returned) =>
        returned.length > 0 ? ComposerMessage.ReceivedReturnedQuestions() : undefined,
    },
    // The draft's uploads, which the page's queue runs; "" holds a keyless draft's.
    uploads: {
      provider: AttachmentUploads.DraftUploads,
      select: (_model, props) => uploadOwner(props),
    },
    // apps/web's pending keys, which outlive a remount but are never saved with the draft.
    pendingKeys: {
      provider: DraftPendingKeys,
      select: (_model, props) => pendingKeysOwner(props),
    },
    // A draft without a storage key holds no comments; "" is that empty member.
    reviewComments: {
      provider: DraftReviewComments,
      select: (_model, props) => storageKeyOf(props) ?? "",
    },
  },
  queries: {
    settings: {
      query: LiveClientSettings,
      args: ({ props }) => (props.onScreen === false ? undefined : {}),
      restore: false,
    },
    // apps/web's autoUpdateEnvironments: only while load balancing picks a draft's machine.
    updateMachines: {
      query: LiveUpdateMachines,
      args: ({ props }) =>
        props.onScreen !== false && (props.autoBalanceUpdateEnvironments ?? []).length > 0
          ? {}
          : undefined,
      restore: false,
    },
    catalog: {
      query: LiveComposerCatalog,
      args: ({ props }) =>
        props.onScreen === false ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
    // The app's keymap, when another machine holds it than the composer's own.
    homeConfig: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.onScreen === false ||
        props.homeEnvironmentId === undefined ||
        props.homeEnvironmentId === props.environmentId
          ? undefined
          : { environmentId: props.homeEnvironmentId },
      restore: false,
    },
    notices: {
      query: LiveComposerNotices,
      args: ({ props }) =>
        props.onScreen === false ? undefined : { environmentId: props.environmentId },
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? ComposerMessage.ChangedNotices() : undefined,
    },
    // Usage limits read the providers' and hubs' limits, wanted only by `/usage-limits` or its panel.
    serverConfig: {
      query: LiveServerConfig,
      args: ({ model, props }) =>
        props.onScreen !== false &&
        (model.usageLimits !== null || model.draft.trimStart().startsWith("/"))
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
    // apps/web's `@` machine rows and chips, read only while a mention or a machine chip needs them.
    environments: {
      query: LiveMentionableEnvironments,
      args: ({ model, props }) =>
        props.onScreen !== false &&
        (activeTrigger(
          model.draft,
          model.cursor,
          model.dismissedTrigger,
          model.caretClosedTrigger,
          model.continuedTrigger,
        )?.kind === "path" ||
          model.annotations.some((record) => record.kind === "environment"))
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
    // apps/web's useProviderRuntimeModeLimits: the local path fallback checks it in full access, and
    // an open permissions picker asks again so it shows the modes this folder rules out.
    runtimeModeLimits: {
      query: GetProviderRuntimeModeLimits,
      args: ({ model, props }) =>
        props.onScreen !== false &&
        props.cwd.length > 0 &&
        (effectiveRuntimeMode(model, props) === "full-access" ||
          model.panel === "runtime" ||
          model.panel === "overflow" ||
          model.pickerPermissionsOpen)
          ? { environmentId: props.environmentId, instanceId: props.provider, cwd: props.cwd }
          : undefined,
      restore: false,
    },
    pullRequests: {
      query: ListMentionablePullRequests,
      debounce: "180 millis",
      args: ({ model, props }) => {
        if (props.onScreen === false) return undefined;
        const trigger = activeTrigger(
          model.draft,
          model.cursor,
          model.dismissedTrigger,
          model.caretClosedTrigger,
          model.continuedTrigger,
        );
        return trigger?.kind === "pull-request" && props.projectId
          ? mentionQueryArgs(
              { environmentId: props.environmentId, projectId: props.projectId },
              trigger.query,
            )
          : undefined;
      },
    },
  },
});

type DraftCommand =
  | ReturnType<typeof SearchFiles.make>
  | ReturnType<typeof SearchThreads.make>
  | ReturnType<typeof PersistDraft.make>
  | ReturnType<typeof focusPrompt>
  | ReturnType<typeof RevokePreview.make>
  | ReturnType<typeof ReleaseUpload.make>
  | ReturnType<typeof SaveStash.make>;

const recallPrompt = ($: ComposerStep, index: number) => {
  const text = restoreTrailingTokenSpace(
    $.props.promptHistory?.[index] ?? "",
    collectComposerPromptInlineTokens,
  );
  return writeDraft($, text, text.length, { placeCaret: true }).evolve({
    historyIndex: index,
    threadMentions: $.props.promptHistoryMentions?.[index] ?? [],
  });
};

/** apps/web: recall past the loaded prompts asks the thread for older ones, then continues. */
const loadEarlierPrompts = ($: ComposerStep, recalled: number) => {
  const page = $.props.promptHistoryEarlier;
  return page == null
    ? $.evolve({ historyLoading: null })
    : $.evolve({ historyLoading: { page, recalled } }).emit(
        ComposerEvents.RequestedEarlierPrompts(),
      );
};

/** Rewrites the prompt, as a picked mention or a key's edit does, with the caret after it. */
const editPrompt = ($: ComposerStep, text: string, cursor: number) =>
  writeDraft($, text, cursor, { placeCaret: true }).evolve({
    menuIndex: 0,
    menuHovered: false,
    dismissedTrigger: null,
    caretClosedTrigger: null,
    continuedTrigger: null,
    historyIndex: null,
  });

/** The prompt editor's edit or caret move, in the draft or an open question's answer. */
const takePromptEdit = (
  $: ComposerStep,
  {
    value,
    cursor,
    textChanged,
    selectionEnd,
  }: { value: string; cursor: number; textChanged: boolean; selectionEnd?: number | undefined },
) => {
  const selection = selectionEnd === undefined ? undefined : { start: cursor, end: selectionEnd };
  const question = openQuestion($.model, $.props);
  if (question !== null) {
    if (!answerTyping(question, $.props)) return $.model;
    // apps/web's trigger follows the answer, so its `@` menu searches as the prompt's does.
    const continued = textChanged
      ? continuedTriggerAfterEdit(
          { ...$.model, draft: question.customAnswer, cursor: question.draft.cursor },
          value,
          cursor,
        )
      : $.model.continuedTrigger;
    const { commands, fields } = triggerSearches($, value, cursor, continued);
    return (
      textChanged
        ? withdrawRestoredAnswer($, question, value, cursor).evolve({
            selection,
            menuIndex: 0,
            continuedTrigger: continued,
            ...triggerStateAfterEdit(value, cursor, $.model.dismissedTrigger, continued),
          })
        : $.evolve({ questionDraft: { ...question.draft, cursor }, selection })
    )
      .evolve(fields)
      .run(...commands);
  }
  if (!textChanged) return moveCaret($, cursor).evolve({ selection });
  // Typing in the prompt returns focus from any open panel.
  return writeDraft($, value, cursor, { typed: true }).evolve({
    selection,
    panel: "none",
    ...triggerStateAfterEdit(
      value,
      cursor,
      $.model.dismissedTrigger,
      continuedTriggerAfterEdit($.model, value, cursor),
    ),
  });
};

/** A caret move without an edit, which can close a suggestion menu but never opens one. */
const moveCaret = ($: ComposerStep, cursor: number) => {
  if (cursor === $.model.cursor) return $.evolve({});
  const state = triggerStateAfterCaretMove($.model.draft, $.model.cursor, cursor, $.model);
  const { commands, fields } = triggerSearches($, $.model.draft, cursor, state.continuedTrigger);
  return $.evolve({ cursor, ...fields, ...state }).run(...commands);
};

/** The searches a trigger at the caret needs that have not run for its query yet. */
const triggerSearches = (
  $: ComposerStep,
  text: string,
  cursor: number | null,
  continued: ComposerTrigger | null = null,
) => {
  const found = activeTrigger(text, cursor, null, null, continued);
  const trigger = found === null ? null : { ...found, query: composerSearchQuery(found) };
  const commands: Array<DraftCommand> = [];
  const fields: {
    fileQuery?: string;
    fileResults?: [];
    threadQuery?: string;
    threadResults?: [];
    projectResults?: [];
  } = {};
  if (trigger?.kind === "path") {
    if ($.props.cwd.length > 0 && trigger.query !== $.model.fileQuery) {
      commands.push(SearchFiles.make({ cwd: $.props.cwd, query: trigger.query }));
      fields.fileQuery = trigger.query;
      fields.fileResults = [];
    }
    if (trigger.query !== $.model.threadQuery) {
      commands.push(
        SearchThreads.make({
          query: trigger.query,
          ...($.props.threadId === undefined ? {} : { excludeThreadId: $.props.threadId }),
        }),
      );
      fields.threadQuery = trigger.query;
      fields.threadResults = [];
      fields.projectResults = [];
    }
  }
  return { commands, fields };
};

/**
 * Writes the prompt text and keeps the caret where the edit left it. Typing saves the draft once
 * it pauses; any other write saves it now.
 */
const writeDraft = (
  $: ComposerStep,
  text: string,
  cursor: number | null,
  options?: {
    readonly placeCaret?: boolean;
    readonly typed?: boolean;
    /** The stored draft to save with the text, when it is not the one the composer holds. */
    readonly stored?: Pick<ComposerModel, "attachments" | "previews"> & {
      readonly files?: ReadonlyArray<StoredDraftFile>;
      readonly imageBytes?: Readonly<Record<string, string>>;
    };
    readonly persist?: boolean;
    /** The draft's comments before this edit, when it changes them itself. */
    readonly reviewComments?: ReadonlyArray<ReviewCommentContext>;
  },
) => {
  const key = persistKeyOf($);
  const typed = options?.typed === true;
  const continuedTrigger =
    typed && cursor !== null ? continuedTriggerAfterEdit($.model, text, cursor) : null;
  const { commands, fields } = triggerSearches($, text, cursor, continuedTrigger);
  const review = key === null ? null : syncReviewComments($, key, text, options?.reviewComments);
  // Only an edit in the prompt deletes a chip; a rewrite (a machine move) renames chips itself.
  const chipFiles = typed ? syncChipFiles($.model, text) : {};
  if (key !== null && !typed && options?.persist !== false) {
    const stored = options?.stored ?? $.model;
    const files = options?.stored?.files ?? draftFiles($.model, text);
    commands.push(
      PersistDraft.make({
        key,
        draft: storedDraft(
          text,
          stored.attachments,
          stored.previews,
          options?.stored?.imageBytes ?? $.model.imageBytes,
          files,
        ),
      }),
    );
  }
  if (options?.placeCaret && cursor !== null) commands.push(focusPrompt());
  const step = $.evolve({
    draft: text,
    cursor,
    unsavedEdits: typed ? $.model.unsavedEdits + 1 : 0,
    // apps/web: editing the draft cancels a send held for its images.
    ...(typed ? { typingEdits: $.model.typingEdits + 1, sendAfterUpload: false } : {}),
    menuIndex: 0,
    menuHovered: false,
    dismissedTrigger: null,
    caretClosedTrigger: null,
    continuedTrigger,
    historyIndex: null,
    historyLoading: null,
    ...fields,
    ...review?.fields,
    ...chipFiles,
  }).run(...commands, ...(review?.commands ?? []));
  return typed && text !== $.model.draft ? step.emit(ComposerEvents.EditedPrompt()) : step;
};

// As many as review comments keep, for the same undo depth.
const RETAINED_FILES = 20;

/**
 * apps/web's reconcileAttachmentContextReferences: a file whose chip text this edit deleted leaves
 * the draft, kept aside, and comes back with its chip (an undo). Images outlive their chips.
 */
const syncChipFiles = (
  model: Pick<ComposerModel, "draft" | "attachments" | "retainedFiles">,
  text: string,
) => {
  if (model.attachments.length === 0 && model.retainedFiles.length === 0) return {};
  const linked = new Set<string>(
    collectComposerContextReferences(text).map((ref) => ref.contextId),
  );
  const wasLinked = new Set<string>(
    collectComposerContextReferences(model.draft).map((ref) => ref.contextId),
  );
  const dropped = model.attachments.filter((attachment) => {
    const id = attachmentContextId(attachment);
    return attachment.type !== "image" && wasLinked.has(id) && !linked.has(id);
  });
  const restored = model.retainedFiles.filter(
    (attachment) =>
      linked.has(attachmentContextId(attachment)) &&
      !model.attachments.some((held) => held.id === attachment.id),
  );
  if (dropped.length === 0 && restored.length === 0) return {};
  const droppedIds = new Set(dropped.map((attachment) => attachment.id));
  const restoredIds = new Set(restored.map((attachment) => attachment.id));
  return {
    attachments: [
      ...model.attachments.filter((attachment) => !droppedIds.has(attachment.id)),
      ...restored,
    ],
    retainedFiles: [
      ...model.retainedFiles.filter((attachment) => !restoredIds.has(attachment.id)),
      ...dropped,
    ].slice(-RETAINED_FILES),
  };
};

// Enough to undo a few removals; older ones are gone, as their references usually are.
const RETAINED_REVIEW_COMMENTS = 20;

/**
 * apps/web's review comment reconciliation: a comment whose reference left the text leaves the
 * draft, kept aside, and a kept-aside one whose reference came back (an undo, a failed send)
 * returns. `comments` are the draft's before this edit.
 */
const syncReviewComments = (
  $: ComposerStep,
  key: string,
  text: string,
  comments: ReadonlyArray<ReviewCommentContext> = $.reads.reviewComments,
) => {
  const retained = $.model.retainedReviewComments;
  const current = $.reads.reviewComments;
  if (comments.length === 0 && retained.length === 0 && current.length === 0) return null;
  const linked = new Set<string>(
    text.includes("review-comment/")
      ? collectComposerContextReferences(text).map((ref) => ref.contextId)
      : [],
  );
  const isLinked = (comment: ReviewCommentContext) =>
    linked.has(reviewCommentContextId(comment.id));
  const kept = comments.filter(isLinked);
  const keptIds = new Set(kept.map((comment) => comment.id));
  const next = [
    ...kept,
    ...retained.filter((comment) => isLinked(comment) && !keptIds.has(comment.id)),
  ];
  const nextIds = new Set(next.map((comment) => comment.id));
  const dropped = comments.filter((comment) => !isLinked(comment));
  const droppedIds = new Set(dropped.map((comment) => comment.id));
  const nextRetained = [
    ...retained.filter((comment) => !nextIds.has(comment.id) && !droppedIds.has(comment.id)),
    ...dropped,
  ].slice(-RETAINED_REVIEW_COMMENTS);
  const unchanged =
    next.length === current.length && next.every((comment, index) => comment === current[index]);
  const retainedUnchanged =
    nextRetained.length === retained.length &&
    nextRetained.every((comment, index) => comment === retained[index]);
  return {
    fields: retainedUnchanged ? {} : { retainedReviewComments: nextRetained },
    commands: unchanged ? [] : [DraftReviewComments.set(key, next)],
  };
};

/** The draft without `contextId`'s reference and the space after it, its caret kept in place. */
const withoutReference = (text: string, cursor: number | null, contextId: string) => {
  const occurrence = collectComposerContextReferences(text).find(
    (reference) => reference.contextId === contextId,
  );
  if (occurrence === undefined) return { text, cursor };
  const end = text[occurrence.end] === " " ? occurrence.end + 1 : occurrence.end;
  const removed = end - occurrence.start;
  return {
    text: text.slice(0, occurrence.start) + text.slice(end),
    cursor:
      cursor === null || cursor <= occurrence.start
        ? cursor
        : Math.max(occurrence.start, cursor - removed),
  };
};

/**
 * The draft as storage keeps it: only data URL thumbnails outlive the page, so only those are
 * saved, and only for attachments still in it.
 */
const storedDraft = (
  text: string,
  attachments: ReadonlyArray<UploadedAttachment>,
  previews: Readonly<Record<string, string>>,
  imageBytes: Readonly<Record<string, string>>,
  files: ReadonlyArray<StoredDraftFile> = [],
): StoredDraft => {
  const kept = Object.fromEntries(
    attachments.flatMap((attachment) => {
      const preview = previews[attachment.id];
      return preview?.startsWith("data:") ? [[attachment.id, preview]] : [];
    }),
  );
  const bytes = Object.fromEntries(
    attachments.flatMap((attachment) => {
      const data = imageBytes[attachment.id];
      return data === undefined ? [] : [[attachment.id, data]];
    }),
  );
  return {
    text,
    attachments: [...attachments],
    ...(Object.keys(kept).length === 0 ? {} : { previews: kept }),
    ...(Object.keys(bytes).length === 0 ? {} : { imageBytes: bytes }),
    ...(files.length === 0 ? {} : { files: [...files] }),
  };
};

/**
 * apps/web's needs-reattach markers: the draft's files that have no upload yet, by name, size and
 * type, for each one the text still has a chip for.
 */
const draftFiles = (
  model: Pick<ComposerModel, "reattach" | "pending">,
  text: string,
): Array<StoredDraftFile> => {
  const linked = new Set<string>(
    collectComposerContextReferences(text).map((ref) => ref.contextId),
  );
  return [
    ...model.reattach,
    ...model.pending.flatMap((entry) =>
      entry.annotation === null
        ? [
            {
              id: entry.id,
              name: entry.file.name,
              mimeType: entry.file.type,
              sizeBytes: entry.file.size,
              replaces: [...entry.replaces],
              ...(entry.dataUrl === null ? {} : { dataUrl: entry.dataUrl }),
            },
          ]
        : [],
    ),
  ].filter((file) => file.replaces.some((id) => linked.has(id)));
};

/** The files a reloaded draft names but lost, while their chips are still in it. */
const liveReattach = (model: Pick<ComposerModel, "reattach" | "draft">) =>
  draftFiles({ reattach: model.reattach, pending: [] }, model.draft);

/** Of those, the ones to attach again: a saved image's bytes upload again on their own. */
const lostFiles = (model: Pick<ComposerModel, "reattach" | "draft">) =>
  liveReattach(model).filter((file) => file.dataUrl === undefined);

const fileFromDataUrl = (file: StoredDraftFile): File | null => {
  const comma = file.dataUrl?.indexOf(",") ?? -1;
  if (file.dataUrl === undefined || comma === -1) return null;
  try {
    const binary = atob(file.dataUrl.slice(comma + 1));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new File([bytes], file.name, { type: file.mimeType });
  } catch {
    return null;
  }
};

// A draft loads before the locale may be shared; intake only resolves copy for its errors.
const lazyMessages =
  (locale: () => string | undefined): Messages =>
  (message, values) =>
    messagesFor(locale())(message, values);

/** apps/web's hydrateImagesFromPersisted: a saved draft's unfinished images upload again. */
const restageSavedImages = (
  $: ComposerStep,
  m: Messages,
  /** Files the page's queue still holds, by staged id: their uploads are joined, not redone. */
  held: ReadonlyArray<{ readonly id: string; readonly file: File }> = [],
) => {
  const live = new Map(held.map((entry) => [entry.id, entry.file]));
  const restored = liveReattach($.model).flatMap((marker) => {
    const file = live.get(marker.id) ?? fileFromDataUrl(marker);
    return file === null ? [] : [{ marker, file }];
  });
  if (restored.length === 0) return $.model;
  const ids = new Set(restored.map((entry) => entry.marker.id));
  const { fields, uploads } = intake(
    $,
    m,
    restored.map((entry) => entry.file),
    {
      draft: $.model.draft,
      replaces: restored.map((entry) => entry.marker.replaces),
      dataUrls: restored.map((entry) => entry.marker.dataUrl ?? null),
      ids: restored.map((entry) => entry.marker.id),
    },
  );
  const previews = new Map(restored.map((entry) => [entry.file, entry.marker.dataUrl ?? null]));
  return $.evolve({
    ...fields,
    pending: fields.pending.map((entry) =>
      previews.has(entry.file) ? { ...entry, previewUrl: previews.get(entry.file) ?? null } : entry,
    ),
    reattach: $.model.reattach.filter((marker) => !ids.has(marker.id)),
  }).run(...uploads);
};

/** The draft an upload belongs to, which finds it in the page's queue after it remounts. */
const uploadOwner = (props: ComposerProps) => storageKeyOf(props) ?? "";

/** A staged file's upload, run by the page's queue for this draft. */
const uploadFile = (
  $: ComposerStep,
  file: File,
  ids: {
    readonly pendingId?: string;
    readonly snapShotId?: string;
    readonly previewUrl?: string;
    readonly retry?: boolean;
  },
) =>
  UploadFile.make({
    file,
    environmentId: $.props.environmentId,
    owner: uploadOwner($.props),
    ...ids,
  });

/** apps/web's releaseAttachmentUpload: a dropped file's previous upload goes too. */
const releaseParkedUpload = ($: ComposerStep, id: string) => {
  const parked = $.model.parkedUploads[id];
  return parked === undefined
    ? []
    : [
        ReleaseUpload.make({
          id: parked.id,
          environmentId: parked.environmentId ?? $.props.environmentId,
          uploaded: true,
        }),
      ];
};

const withoutParkedUpload = ($: ComposerStep, id: string) =>
  $.model.parkedUploads[id] === undefined
    ? $.model
    : $.evolve({
        parkedUploads: (map) =>
          Object.fromEntries(Object.entries(map).filter(([key]) => key !== id)),
      });

/** A staged file that went up again for another machine keeps its parked upload once it lands. */
const rekeyParkedUpload = (
  $: ComposerStep,
  pendingId: string | undefined,
  attachmentId: string,
) => {
  const parked = pendingId === undefined ? undefined : $.model.parkedUploads[pendingId];
  if (pendingId === undefined || parked === undefined) return $.model;
  return $.evolve({
    parkedUploads: (map) => ({
      ...Object.fromEntries(Object.entries(map).filter(([key]) => key !== pendingId)),
      [attachmentId]: parked,
    }),
  });
};

/** An uploaded image's kept bytes as a file to upload again; null for none. */
const imageFileOf = (attachment: UploadedAttachment, dataUrl: string | undefined) => {
  const comma = dataUrl?.indexOf(",") ?? -1;
  if (dataUrl === undefined || comma === -1) return null;
  try {
    const binary = atob(dataUrl.slice(comma + 1));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new File([bytes], attachment.name, { type: attachment.mimeType });
  } catch {
    return null;
  }
};

/** A staged file's own chip: a fresh pick shows one from the start, as apps/web's. */
const pendingChipId = (entry: Pick<PendingAttachment, "type" | "id">) =>
  toKindScopedComposerContextId(entry.type, entry.id);

// A queued message loaded for editing is not the thread's draft, so nothing saves over it.
const persistKeyOf = ($: Pick<ComposerStep, "model" | "props">) =>
  $.model.replacing === null ? storageKeyOf($.props) : null;

const draftToSave = (model: ComposerModel) =>
  storedDraft(
    model.draft,
    model.attachments,
    model.previews,
    model.imageBytes,
    draftFiles(model, model.draft),
  );

/** The save of edits the autosave is still waiting on, if any. */
const pendingDraftSave = ($: ComposerStep) => {
  const key = persistKeyOf($);
  return key === null || ($.model.unsavedEdits === 0 && $.model.saveRefused !== true)
    ? null
    : PersistDraft.make({ key, draft: draftToSave($.model) });
};

const saveDraftNow = ($: ComposerStep) => {
  const save = pendingDraftSave($);
  return save === null ? $.model : $.evolve({ unsavedEdits: 0 }).run(save);
};

const persistAttachments = (
  $: ComposerStep,
  attachments: ReadonlyArray<UploadedAttachment>,
  text: string = $.model.draft,
  previews: Readonly<Record<string, string>> = $.model.previews,
  imageBytes: Readonly<Record<string, string>> = $.model.imageBytes,
) => {
  const key = persistKeyOf($);
  return key === null
    ? null
    : PersistDraft.make({
        key,
        draft: storedDraft(text, attachments, previews, imageBytes, draftFiles($.model, text)),
      });
};

/** A thread's context reference as the prompt carries it, the way a picked `@` mention writes it. */
const threadReference = (environmentId: EnvironmentId, mention: ThreadMention) =>
  `${formatComposerContextReference(
    threadContextRecord({ environmentId, threadId: mention.threadId }, mention.title),
  )} `;

/**
 * apps/web's thread drop while the agent asks: the chips go in the answer at the caret, a space
 * before them when the text runs up to it; an answer that can't be typed now refuses them.
 */
const dropThreadsIntoAnswer = (
  $: ComposerStep,
  m: Messages,
  question: QuestionProgress,
  mentions: ReadonlyArray<ThreadMention>,
) => {
  if (!answerTyping(question, $.props)) {
    return $.send(
      Toast.Owner,
      Toast.add({
        id: "composer-thread-drop",
        variant: "error",
        title: m(msg("Unable to add thread")),
        description: m(msg("The composer is busy; try again once it is ready.")),
      }),
    );
  }
  const text = mentions.map((mention) => threadReference($.props.environmentId, mention)).join("");
  const answer = question.customAnswer;
  const caret = Math.min(question.draft.cursor ?? answer.length, answer.length);
  const leading = caret > 0 && !/\s/.test(answer[caret - 1] ?? "") ? " " : "";
  const next = replaceRange(answer, caret, caret, `${leading}${text}`);
  return $.evolve({
    questionDraft: typeAnswer(question, next.text, next.cursor),
    threadMentions: (list) => mentions.reduce((acc, mention) => withMention(mention)(acc), list),
  }).run(focusPrompt());
};

const withMention = (mention: ThreadMention) => (list: ReadonlyArray<ThreadMention>) => [
  ...list.filter((entry) => entry.threadId !== mention.threadId),
  mention,
];

class ReadUsageLimitsClock extends Command.Service<ReadUsageLimitsClock>()(
  "t3/ComposerReadUsageLimitsClock",
  { args: {}, success: ComposerMessage },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => ComposerMessage.OpenedUsageLimits({ nowMs })),
    ),
  );
}

/**
 * apps/web's useEnvironmentScope for the panel's "Use": false until the session is known, so the
 * panel opens at once while a reconnecting machine's grants are still on their way.
 */
class ReadUsageLimitsGrant extends Command.Service<ReadUsageLimitsGrant>()(
  "t3/ComposerReadUsageLimitsGrant",
  { args: { key: Schema.String }, success: ComposerMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ key }) =>
        Effect.map(api.canManageProviders, (canRedeem) =>
          ComposerMessage.ResolvedUsageLimitsGrant({ key, canRedeem }),
        );
    }),
  );
}

const CREDIT_OUTCOME_TEXT = {
  reset: msg("Reset applied. Your windows have cleared."),
  nothingToReset: msg("Nothing to reset right now."),
  noCredit: msg("No reset credit left."),
  alreadyRedeemed: msg("That credit was already redeemed."),
} as const;

/** apps/web's useResetCredit redeem: spends the credit and says how it went. */
class RedeemResetCredit extends Command.Service<RedeemResetCredit>()(
  "t3/ComposerRedeemResetCredit",
  {
    args: {
      account: Schema.String,
      input: ProviderConsumeResetCreditInput,
      locale: Schema.optional(Schema.String),
    },
    success: ComposerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ account, input, locale }) => {
        const m = messagesFor(locale);
        return api.consumeResetCredit(input).pipe(
          Effect.match({
            onSuccess: (result) =>
              ComposerMessage.CompletedRedeemCredit({
                account,
                status: result.warning ?? m(CREDIT_OUTCOME_TEXT[result.outcome]),
              }),
            onFailure: (error) =>
              ComposerMessage.CompletedRedeemCredit({
                account,
                status:
                  errorDisplayMessage(error.cause, m) ?? m(msg("Could not use the reset credit.")),
              }),
          }),
        );
      };
    }),
  );
}

/**
 * apps/web's usageLimitsKey: answering a question or switching provider closes the panel. The
 * composer has no run id or approvals, so a turn starting closes it too (`ChangedUsageLimitsScope`).
 */
const usageLimitsKey = (props: ComposerProps) =>
  [storageKeyOf(props) ?? "", props.provider, props.pendingQuestion?.requestId ?? ""].join(":");

const usageLimitsReport = (config: ServerConfig | null, props: ComposerProps, now: number) =>
  config === null
    ? null
    : collectProviderUsageLimits(
        props.provider,
        config.providers,
        config.usageLimitSources ?? [],
        now,
        props.model,
      );

/**
 * apps/web's usageLimitsOffered: `/usage-limits` opens the panel only when the selected provider
 * has limits, outside a queued message's edit and with nothing but the prompt in the draft.
 */
const usageLimitsOffered = ($: ComposerStep) => {
  const config = Option.getOrNull(AsyncResult.value($.queries.serverConfig));
  const driver = config?.providers.find((entry) => entry.instanceId === $.props.provider)?.driver;
  return (
    config !== null &&
    driver !== undefined &&
    hasProviderUsageLimits(driver, config.providers, config.usageLimitSources ?? []) &&
    $.model.replacing === null &&
    $.model.attachments.length === 0 &&
    $.model.pending.length === 0 &&
    $.model.annotations.length === 0 &&
    $.model.replyTo === null
  );
};

/** Whether the panel would open; a report's presence does not depend on the time it is read at. */
const usageLimitsAvailable = ($: ComposerStep) =>
  usageLimitsReport(Option.getOrNull(AsyncResult.value($.queries.serverConfig)), $.props, 0) !==
  null;

/** The open panel's banner, while its key still matches (apps/web's render-time reset). */
const usageLimitsBanner = (
  model: ComposerModel,
  props: ComposerProps,
  serverConfig: AsyncResult.AsyncResult<ServerConfig, unknown>,
  redeeming: boolean,
) => {
  const panel = model.usageLimits;
  if (
    panel === null ||
    panel.key !== usageLimitsKey(props) ||
    (props.isRunning && !panel.running)
  ) {
    return null;
  }
  const report = usageLimitsReport(
    Option.getOrNull(AsyncResult.value(serverConfig)),
    props,
    panel.nowMs,
  );
  // A fresh id per opening: the stack keeps the last dismissed id as "exiting".
  return report === null
    ? null
    : {
        id: `usage-limits:${panel.key}:${panel.nowMs}`,
        report,
        revealed: panel.revealed,
        canRedeem: panel.canRedeem,
        redeeming: redeeming ? panel.redeemingCredit : null,
        creditStatus: panel.creditStatus,
        confirmingCredit: panel.confirmingCredit?.choice ?? null,
      };
};

/** apps/web's composerDraftHasNonPromptContent, negated: the draft is its prompt and nothing else. */
const holdsOnlyText = (model: ComposerModel) =>
  model.replacing === null &&
  model.attachments.length === 0 &&
  model.pending.length === 0 &&
  model.annotations.length === 0 &&
  model.replyTo === null;

const forkUnavailable = (m: Messages) =>
  Toast.add({ id: "composer-fork", variant: "info", title: m(FORK_UNAVAILABLE) });

/** `/fork` asks the thread for its reply; the command stays in the draft until it is found. */
const requestFork = ($: ComposerStep, expected: string, rangeStart: number, rangeEnd: number) =>
  $.props.fork === true
    ? $.emit(ComposerEvents.RequestedFork({ expected, rangeStart, rangeEnd }))
    : $.send(Toast.Owner, forkUnavailable(messagesFor($.reads.i18n.locale)));

const usageLimitsUnavailable = (m: Messages) =>
  Toast.add({
    id: "composer-usage-limits",
    variant: "info",
    title: m(msg("Usage limits are unavailable for this provider")),
  });

let pendingSeq = 0;
// A saved draft keeps a staged file's chip, so its id must not repeat after a reload.
const pendingTag = Math.random().toString(36).slice(2, 8);
let droppedThreadSeq = 0;

interface IntakeOptions {
  /** A long paste attached as a file, which a toast names when it lands. */
  readonly pastedText?: boolean;
  /** The preview annotation whose screenshot this is. */
  readonly annotation?: string;
  /** For each file, the preview annotation whose screenshot it is, as a rewound message's. */
  readonly annotations?: ReadonlyArray<string | undefined>;
  /** The prompt the files join, when the same update rewrites it first. */
  readonly draft?: string;
  /** Where their chips go in `draft`. */
  readonly cursor?: number;
  /** The chips go in at `cursor` while the caret stays where the user left it. */
  readonly keepCaret?: boolean;
  /** The prompt text their chips replace, as a paste over a selection does. */
  readonly selection?: { readonly start: number; readonly end: number };
  /** For each file, the references already in the draft it takes over when it lands. */
  readonly replaces?: ReadonlyArray<ReadonlyArray<string>>;
  /** For each file, the bytes a saved draft kept, so they need not be read again. */
  readonly dataUrls?: ReadonlyArray<string | null>;
  /** For each file, the id it was staged under, so its upload in the page's queue is joined. */
  readonly ids?: ReadonlyArray<string>;
  /** For each file, its path on this computer when known, such as a saved recording's. */
  readonly localPaths?: ReadonlyArray<string | null>;
  /** Files whose path could not be used: they upload, without trying the path again. */
  readonly uploadOnly?: boolean;
  /** For each file, the attachments and chips it lands ahead of, as where it was picked. */
  readonly later?: ReadonlyArray<ReadonlyArray<string>>;
}

/** An empty image is refused before it takes a slot a readable image later in the batch needs. */
const emptyImageError = (source: File, m: Messages) =>
  classifyComposerAttachmentFile(source) === "image" && source.size === 0
    ? m(msg`'${{ name: source.name }}' could not be read as an image.`)
    : null;

/** apps/web's per-file intake checks: image types and the server's file limit. */
const admitFile = (
  source: File,
  fileLimit: number | null,
  route: IndirectUploadRoute | null,
  m: Messages,
): { readonly file: File; readonly type: "image" | "file" } | { readonly error: string } => {
  const kind = classifyComposerAttachmentFile(source);
  if (kind === "unsupported-image") {
    return {
      error: m(
        msg`'${{ name: source.name }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`,
      ),
    };
  }
  if (kind === "image") return { file: source, type: "image" };
  if (fileLimit === null) {
    return { error: m(msg("This server does not support file attachments.")) };
  }
  if (source.size <= 0) {
    return { error: m(msg`'${{ name: source.name }}' is empty or could not be read.`) };
  }
  if (source.size > fileLimit) {
    return {
      error: uploadTooLargeMessage(
        { name: source.name, sizeBytes: source.size },
        fileLimit,
        route,
        m,
      ),
    };
  }
  const mimeType = composerFileAttachmentMimeType(source);
  return {
    file:
      mimeType === source.type
        ? source
        : new File([source], source.name, { type: mimeType, lastModified: source.lastModified }),
    type: "file",
  };
};

/**
 * apps/web canFallbackLocalFileToPath: in full access the agent can read a file the server cannot
 * take, so its path goes in instead. Whether the server reads this disk is the command's check.
 */
const localPathFallback = ($: ComposerStep) => {
  const catalogProvider = findCatalogProvider(viewOf($).catalog, $.props.provider);
  const limits = Option.getOrElse(AsyncResult.value($.queries.runtimeModeLimits), () => []);
  return (
    effectiveRuntimeMode($.model, $.props) === "full-access" &&
    compatibleRuntimeModes(catalogProvider?.supportedRuntimeModes).includes("full-access") &&
    $.props.runtimeModeDenials?.["full-access"] === undefined &&
    // apps/web: a provider that cannot run full access in this folder cannot read the path either.
    !limits.some((limit) => limit.mode === "full-access")
  );
};

/**
 * apps/web's canInsertComposerText for an answer: writing it clears picked options, and a
 * multi-select that needs a few picks ignores typed text.
 */
const answerTakesPaths = (progress: QuestionProgress, props: ComposerProps) =>
  answerTyping(progress, props) &&
  progress.selected.length === 0 &&
  !(
    progress.question.multiSelect === true &&
    progress.question.required === true &&
    progress.question.minSelections !== undefined
  );

/**
 * apps/web's commitLocalFileFallbackPaths: the paths go in at the caret, a space before them when
 * the text runs up to it and one after; an answer with a literal starting text takes them bare.
 */
const insertLocalPaths = ($: ComposerStep, paths: ReadonlyArray<string>) => {
  const question = openQuestion($.model, $.props);
  if (question !== null && !answerTakesPaths(question, $.props)) return $.model;
  const literal = question !== null && question.question.initialAnswer !== undefined;
  const text = `${paths.map((path) => (literal ? path : serializeComposerFileLink(path))).join(" ")} `;
  const prompt = question === null ? $.model.draft : question.customAnswer;
  const caret = Math.min(
    (question === null ? $.model.cursor : question.draft.cursor) ?? prompt.length,
    prompt.length,
  );
  // apps/web replaces the live selection; one the editor reported from this caret still holds.
  const selected =
    $.model.selection !== undefined &&
    $.model.selection.start === caret &&
    $.model.selection.end <= prompt.length
      ? $.model.selection.end
      : caret;
  const leading = caret > 0 && !/\s/.test(prompt[caret - 1] ?? "") ? " " : "";
  const end = prompt[selected] === " " ? selected + 1 : selected;
  const next = replaceRange(prompt, caret, end, `${leading}${text}`);
  return question === null
    ? writeDraft($, next.text, next.cursor, { placeCaret: true }).evolve({ selection: undefined })
    : $.evolve({
        questionDraft: typeAnswer(question, next.text, next.cursor),
        selection: undefined,
      });
};

/** Why the server cannot take `source`, when the path fallback can stand in for it. */
const unstageableError = (
  source: File,
  fileLimit: number | null,
  route: IndirectUploadRoute | null,
  m: Messages,
) => {
  if (source.size <= 0) return null;
  const admitted = admitFile(source, fileLimit, route, m);
  if ("error" in admitted) return admitted.error;
  return admitted.type === "image" && source.size > MAX_COMPRESSIBLE_SOURCE_BYTES
    ? m(msg`'${{ name: source.name }}' is too large to attach, even after compression.`)
    : null;
};

/**
 * apps/web's attachment intake: each file is checked before anything reads it (the per-message
 * limit, image types, the server's file limit), then gets its tile at once and uploads.
 */
const intake = (
  $: ComposerStep,
  m: Messages,
  files: ReadonlyArray<File>,
  options: IntakeOptions = {},
) => {
  const catalog = viewOf($).catalog;
  const fileLimit = fileAttachmentStagingLimit(
    catalog === null ? undefined : catalog.fileAttachmentMaxBytes,
  );
  const route = catalog?.indirectUploadRoute ?? null;
  // apps/web: an image only gets an inline chip when the prompt already says something.
  const imageChips =
    replaceComposerContextReferences(options.draft ?? $.model.draft, () => "").trim().length > 0;
  const base = options.draft ?? $.model.draft;
  // apps/web: a picked file that matches a lost one takes its place, and its chip, in no new slot.
  const markers =
    options.replaces === undefined ? liveReattach({ reattach: $.model.reattach, draft: base }) : [];
  // A file matching a held one by name, type and size uploads so its bytes can be compared, and a
  // byte-for-byte repeat is dropped once it lands. A held file restored without its bytes can't
  // be compared, so apps/web never counts it as repeated.
  const claimed = new Set<string>();
  let reserved = $.model.attachments.length + $.model.pending.length + markers.length;
  let error: string | null = null;
  const accepted: Array<PendingAttachment> = [];
  // A restored file keeps its id, so its old chip names it; only a new chip goes in the text.
  const ownChips = new Set<string>();
  const fallback =
    options.annotation === undefined && options.uploadOnly !== true && localPathFallback($);
  const byPath: Array<{
    readonly file: File;
    readonly error: string;
    readonly upload: boolean;
    readonly path: string | null;
    readonly earlier: number;
  }> = [];
  for (const [index, source] of files.entries()) {
    const kind = classifyComposerAttachmentFile(source);
    const marker =
      kind === "file"
        ? markers.find(
            (candidate) =>
              !claimed.has(candidate.id) &&
              candidate.name === source.name &&
              candidate.sizeBytes === source.size &&
              (candidate.mimeType === source.type ||
                candidate.mimeType === composerFileAttachmentMimeType(source)),
          )
        : undefined;
    const unstageable = fallback ? unstageableError(source, fileLimit, route, m) : null;
    // A direct route would upload a file past the usual cap; its path avoids the copy. A pick
    // that restores a needs-reattach marker uploads, or the marker would stay broken.
    const oversized =
      fallback &&
      unstageable === null &&
      kind === "file" &&
      source.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES &&
      marker === undefined;
    if (unstageable !== null || oversized) {
      byPath.push({
        file: source,
        error:
          unstageable ??
          fileAttachmentTooLargeMessage(source.name, PROVIDER_SEND_TURN_MAX_FILE_BYTES, m),
        upload: unstageable === null,
        path: options.localPaths?.[index] ?? null,
        // apps/web: should it upload after all, it lands behind only what was ahead of it here.
        // Tiles land in the order they were added, so a count still names them once they land.
        earlier: $.model.attachments.length + $.model.pending.length + accepted.length,
      });
      continue;
    }
    const replaces = marker?.replaces ?? options.replaces?.[index] ?? [];
    const empty = emptyImageError(source, m);
    if (empty !== null) {
      error = empty;
      continue;
    }
    if (marker === undefined && reserved >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      error = m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
      );
      continue;
    }
    const admitted = admitFile(source, fileLimit, route, m);
    if ("error" in admitted) {
      error = admitted.error;
      continue;
    }
    // apps/web: an image too large to compress is refused before it takes a slot.
    if (admitted.type === "image" && source.size > MAX_COMPRESSIBLE_SOURCE_BYTES) {
      error = m(msg`'${{ name: source.name }}' is too large to attach, even after compression.`);
      continue;
    }
    const { file, type } = admitted;
    pendingSeq += 1;
    const id = options.ids?.[index] ?? `pending-${pendingTag}-${pendingSeq}`;
    const ownChip =
      options.annotation === undefined && replaces.length === 0 && (kind !== "image" || imageChips);
    accepted.push({
      id,
      file,
      type,
      status: "uploading",
      error: null,
      uploaded: null,
      previewUrl: null,
      dedupKey: null,
      // Its chip is in the text from the start, so landing takes that chip over.
      inlineChip: false,
      pastedText: options.pastedText === true,
      annotation: options.annotations?.[index] ?? options.annotation ?? null,
      replaces: ownChip ? [pendingChipId({ type, id })] : [...replaces],
      dataUrl: type === "image" ? (options.dataUrls?.[index] ?? null) : null,
      notSaved: false,
      ...(options.later?.[index] === undefined ? {} : { later: options.later[index] }),
    });
    if (ownChip) ownChips.add(id);
    if (marker === undefined) reserved += 1;
    else claimed.add(marker.id);
  }
  const chips = accepted.filter((entry) => ownChips.has(entry.id));
  const replaced = options.selection;
  const inserted =
    chips.length === 0
      ? null
      : insertAttachmentReferences(
          replaced === undefined ? base : replaceRange(base, replaced.start, replaced.end, "").text,
          replaced === undefined
            ? Math.min(options.cursor ?? $.model.cursor ?? base.length, base.length)
            : replaced.start,
          chips.map((entry) => ({
            type: entry.type,
            id: ChatAttachmentId.make(entry.id),
            name: entry.file.name,
            mimeType: entry.file.type,
            sizeBytes: entry.file.size,
          })),
        );
  const keptCaret = (text: string) => {
    const caret = Math.min($.model.cursor ?? base.length, base.length);
    return caret < (options.cursor ?? base.length) ? caret : caret + text.length - base.length;
  };
  const pending = [...$.model.pending, ...accepted];
  const reattach = $.model.reattach.filter((marker) => !claimed.has(marker.id));
  const key = persistKeyOf($);
  return {
    fields: {
      uploading: $.model.uploading + accepted.length,
      pending,
      uploadError: error,
      dragActive: false,
      ...(claimed.size === 0 ? {} : { reattach }),
      ...(inserted === null
        ? {}
        : {
            draft: inserted.text,
            cursor: options.keepCaret === true ? keptCaret(inserted.text) : inserted.cursor,
          }),
    },
    uploads: [
      // The chips are in the draft before the bytes land, so a reload names what it lost.
      ...(inserted === null || key === null
        ? []
        : [
            PersistDraft.make({
              key,
              draft: storedDraft(
                inserted.text,
                $.model.attachments,
                $.model.previews,
                $.model.imageBytes,
                draftFiles({ reattach, pending }, inserted.text),
              ),
            }),
          ]),
      ...accepted.map((entry) => uploadFile($, entry.file, { pendingId: entry.id })),
      ...(byPath.length === 0
        ? []
        : [
            ResolveLocalFilePaths.make({
              environmentId: $.props.environmentId,
              files: byPath.map((entry) => entry.file),
              errors: byPath.map((entry) => entry.error),
              uploads: byPath.map((entry) => entry.upload),
              paths: byPath.map((entry) => entry.path),
              earlier: byPath.map((entry) => entry.earlier),
            }),
          ]),
      ...accepted.flatMap((entry) =>
        entry.type === "image" && entry.annotation === null && entry.dataUrl === null
          ? [ReadDraftImage.make({ id: entry.id, file: entry.file })]
          : [],
      ),
      // apps/web's image and video tiles show the picture, or a first frame, from the start, and a
      // voice note plays from its local copy.
      ...accepted.flatMap((entry) =>
        (entry.type === "image" && entry.annotation === null && !isHeicImageFile(entry.file)) ||
        videoMimeType({ name: entry.file.name, mimeType: entry.file.type }) !== null ||
        voiceMessageDuration({
          name: entry.file.name,
          mimeType: entry.file.type,
          sizeBytes: entry.file.size,
        }) !== null
          ? [MakeLocalPreview.make({ id: entry.id, file: entry.file, open: false })]
          : [],
      ),
    ],
  };
};

/**
 * apps/web's addLateFiles: files whose path could not be used upload where they were picked, ahead
 * of what followed them then or since, their chips before the first of those. Files with the same
 * place go together, each place reckoned from the draft as it was before any of them.
 */
const uploadLateFiles = (
  uploads: ReadonlyArray<{ readonly file: File; readonly earlier: number }>,
) => {
  const groups: Array<{ readonly earlier: number; readonly files: Array<File> }> = [];
  for (const { file, earlier } of uploads) {
    const group = groups.at(-1);
    if (group?.earlier === earlier) group.files.push(file);
    else groups.push({ earlier, files: [file] });
  }
  let held: ReadonlyArray<{ readonly type: "image" | "file"; readonly id: string }> | null = null;
  return groups.map((group) => ($: ComposerStep) => {
    held ??= [...$.model.attachments, ...$.model.pending];
    const later = held.slice(group.earlier);
    const ahead = new Set(
      later.map((entry) => toKindScopedComposerContextId(entry.type, entry.id)),
    );
    const chip = collectComposerContextReferences($.model.draft).find((reference) =>
      ahead.has(reference.contextId),
    );
    const laterIds = later.map((entry) => entry.id);
    return uploadFiles($, messagesFor($.reads.i18n.locale), group.files, {
      uploadOnly: true,
      later: group.files.map(() => laterIds),
      ...(chip === undefined ? {} : { cursor: chip.start, keepCaret: true }),
    });
  });
};

const uploadFiles = (
  $: ComposerStep,
  m: Messages,
  files: ReadonlyArray<File>,
  options: IntakeOptions = {},
) => {
  if (files.length === 0) return $.model;
  const target = intakeTarget($);
  if (target === "refused") return $.model;
  if (target === "question refused") return questionRefusedFiles($, m);
  if (target !== "draft") return attachToQuestion($, m, questionTargetOf(target), files);
  const { fields, uploads } = intake($, m, files, options);
  return $.evolve(fields).run(...uploads);
};

/**
 * apps/web's questionAttachmentTarget: an open question takes files of its own when the server's
 * config is known and the question takes a typed answer.
 */
const questionTakesFiles = (catalog: ComposerView["catalog"], progress: QuestionProgress) =>
  catalog !== null && progress.question.allowCustomAnswer !== false;

/** apps/web's stageComposerAttachments guards: where picked, pasted or dropped files go. */
const intakeTarget = (
  $: ComposerStep,
): "draft" | "refused" | "question refused" | QuestionProgress => {
  if ($.props.rewinding === true || frozenForVoiceSend($.model)) return "refused";
  const progress = openQuestion($.model, $.props);
  if (progress === null) return "draft";
  return questionTakesFiles(viewOf($).catalog, progress) && $.props.answeringQuestion !== true
    ? progress
    : "question refused";
};

const questionRefusedFiles = ($: ComposerStep, m: Messages) =>
  $.evolve({ dragActive: false }).send(
    Toast.Owner,
    Toast.add({
      id: "composer-question-attachments",
      variant: "error",
      title: m(msg("This question cannot accept attachments.")),
    }),
  );

/** The open request's files, which share one message's attachment limit as apps/web's. */
const requestAttachments = (
  model: Pick<ComposerModel, "questionAttachments">,
  progress: QuestionProgress,
) => model.questionAttachments.filter((entry) => entry.requestId === progress.pending.requestId);

/** The question an answer's files belong to. */
interface QuestionTarget {
  readonly requestId: RuntimeRequestId;
  readonly questionId: string;
}

const questionTargetOf = (progress: QuestionProgress): QuestionTarget => ({
  requestId: progress.pending.requestId,
  questionId: progress.question.id,
});

/** The files a request's answers hold or are still downloading; each takes a send slot. */
const reservedRequestAttachments = (
  model: Pick<ComposerModel, "questionAttachments" | "questionImports">,
  requestId: RuntimeRequestId,
) =>
  model.questionAttachments.filter((entry) => entry.requestId === requestId).length +
  model.questionImports.filter((entry) => entry.live && entry.requestId === requestId).length;

/** apps/web's intake into a question's attachment draft: checked the same, uploaded at once. */
const attachToQuestion = (
  $: ComposerStep,
  m: Messages,
  target: QuestionTarget,
  files: ReadonlyArray<File>,
  /** The download slot these files came in on, which they release. */
  landed?: QuestionImport,
) => {
  const catalog = viewOf($).catalog;
  const fileLimit = fileAttachmentStagingLimit(
    catalog === null ? undefined : catalog.fileAttachmentMaxBytes,
  );
  const route = catalog?.indirectUploadRoute ?? null;
  let reserved =
    reservedRequestAttachments($.model, target.requestId) - (landed?.live === true ? 1 : 0);
  let error: string | null = null;
  const accepted: Array<QuestionAttachment> = [];
  const progress = openQuestion($.model, $.props);
  const fallback =
    progress !== null &&
    progress.pending.requestId === target.requestId &&
    progress.question.id === target.questionId &&
    answerTakesPaths(progress, $.props) &&
    localPathFallback($);
  const byPath: Array<{ readonly file: File; readonly error: string }> = [];
  for (const source of files) {
    const unstageable = fallback ? unstageableError(source, fileLimit, route, m) : null;
    if (unstageable !== null) {
      byPath.push({ file: source, error: unstageable });
      continue;
    }
    const empty = emptyImageError(source, m);
    if (empty !== null) {
      error = empty;
      continue;
    }
    if (reserved >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      error = m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
      );
      continue;
    }
    const admitted = admitFile(source, fileLimit, route, m);
    if ("error" in admitted) {
      error = admitted.error;
      continue;
    }
    pendingSeq += 1;
    accepted.push({
      id: `question-${pendingTag}-${pendingSeq}`,
      requestId: target.requestId,
      questionId: target.questionId,
      file: admitted.file,
      type: admitted.type,
      status: "uploading",
      error: null,
      uploaded: null,
      previewUrl: null,
    });
    reserved += 1;
  }
  // apps/web: a file picked again in place of a marker with its name and size takes its row.
  const replaced = new Set(
    $.model.questionAttachments.flatMap((entry) =>
      entry.reattach !== undefined &&
      entry.questionId === target.questionId &&
      accepted.some(
        (added) =>
          added.file.name === entry.reattach?.name && added.file.size === entry.reattach.sizeBytes,
      )
        ? [entry.id]
        : [],
    ),
  );
  return $.evolve({
    questionAttachments: (list) => [
      ...list.filter((entry) => !replaced.has(entry.id)),
      ...accepted,
    ],
    questionImports: (list) => list.filter((entry) => entry !== landed),
    uploadError: error,
    dragActive: false,
  }).run(
    ...accepted.map((entry) => uploadFile($, entry.file, { pendingId: entry.id })),
    // apps/web keeps an answer's image bytes from the start, so a reload uploads it again.
    ...accepted.flatMap((entry) =>
      entry.type === "image" ? [ReadDraftImage.make({ id: entry.id, file: entry.file })] : [],
    ),
    ...(byPath.length === 0
      ? []
      : [
          ResolveLocalFilePaths.make({
            environmentId: $.props.environmentId,
            files: byPath.map((entry) => entry.file),
            errors: byPath.map((entry) => entry.error),
            uploads: byPath.map(() => false),
            paths: byPath.map(() => null),
            earlier: byPath.map(() => 0),
          }),
        ]),
  );
};

/** The open question's uploaded files, as they are saved for it. */
const savedQuestionFiles = (
  model: Pick<ComposerModel, "questionAttachments">,
  requestId: string,
): ReadonlyArray<SavedQuestionFile> =>
  model.questionAttachments.flatMap((entry): ReadonlyArray<SavedQuestionFile> => {
    if (entry.requestId !== requestId) return [];
    if (entry.status === "ready" && entry.uploaded !== null) {
      return [
        {
          questionId: entry.questionId,
          uploaded: entry.uploaded,
          ...(entry.dataUrl === undefined ? {} : { dataUrl: entry.dataUrl }),
        },
      ];
    }
    // apps/web saves a file still uploading as a marker, which a reload asks to attach again.
    const marker = entry.reattach ?? {
      id: entry.id,
      name: entry.file.name,
      mimeType: entry.file.type || "application/octet-stream",
      sizeBytes: entry.file.size,
      replaces: [],
      ...(entry.dataUrl === undefined ? {} : { dataUrl: entry.dataUrl }),
    };
    return [{ questionId: entry.questionId, marker }];
  });

/** apps/web's needs-reattach row for a question file saved before its upload finished. */
const reattachQuestionFile = (
  requestId: RuntimeRequestId,
  questionId: string,
  marker: StoredDraftFile,
  m: Messages,
): QuestionAttachment => ({
  id: marker.id,
  requestId,
  questionId,
  file: new File([], marker.name, { type: marker.mimeType }),
  type: marker.mimeType.startsWith("image/") ? "image" : "file",
  status: "failed",
  error: m(reattachBlockReason(1) ?? msg("Upload failed")),
  uploaded: null,
  previewUrl: marker.dataUrl ?? null,
  reattach: marker,
});

/** A saved file of the question's, uploaded, back on its answer; its bytes stay on the server. */
const restoredQuestionFile = (
  requestId: RuntimeRequestId,
  { questionId, uploaded, dataUrl }: Extract<SavedQuestionFile, { readonly uploaded: unknown }>,
): QuestionAttachment => ({
  id: `question-saved-${uploaded.id}`,
  requestId,
  questionId,
  file: new File([], uploaded.name, { type: uploaded.mimeType }),
  type: uploaded.type,
  status: "ready",
  error: null,
  uploaded,
  previewUrl: dataUrl ?? null,
  ...(dataUrl === undefined ? {} : { dataUrl }),
});

const questionAttachment = ($: ComposerStep, id: string | undefined) =>
  id === undefined ? undefined : $.model.questionAttachments.find((entry) => entry.id === id);

const updateQuestionAttachment = (
  $: ComposerStep,
  id: string,
  update: (entry: QuestionAttachment) => QuestionAttachment | null,
) =>
  $.evolve({
    questionAttachments: (list) =>
      list.flatMap((entry) => {
        if (entry.id !== id) return [entry];
        const next = update(entry);
        return next === null ? [] : [next];
      }),
  });

/** Blob previews of question files that leave; a data URL thumbnail needs nothing. */
const revokeQuestionPreviews = (entries: ReadonlyArray<QuestionAttachment>) =>
  entries.flatMap((entry) =>
    entry.previewUrl?.startsWith("blob:") === true
      ? [RevokePreview.make({ url: entry.previewUrl })]
      : [],
  );

/** Takes the comment editor away; a fresh Cite's quote goes with it. */
const discardCitationComment = ($: ComposerStep) => {
  const open = $.model.citationComment;
  if (open === null) return $.model;
  const removed =
    open.removeOnCancel === null
      ? null
      : withoutCitation($.model.draft, open.start, open.removeOnCancel);
  if (removed !== null) {
    return writeDraft($, removed.text, removed.cursor, { placeCaret: true }).evolve({
      citationComment: null,
    });
  }
  const match = citationAt($.model.draft, open.start);
  const persist = persistAttachments($, $.model.attachments);
  const step = $.evolve({ citationComment: null }).run(...(persist === null ? [] : [persist]));
  return match === null
    ? step
    : step.evolve({ cursor: caretAfter($.model.draft, match.end) }).run(focusPrompt());
};

/** Leaves "Discard your comment?" for the field, where its caret and selection still are. */
const keepEditingCitationComment = ($: ComposerStep) => {
  const open = $.model.citationComment;
  return open === null
    ? $.model
    : $.evolve({ citationComment: { ...open, confirmingDiscard: false } }).run(
        HtmlCommand.focus(CitationCommentRef, silent),
      );
};

/** apps/web's AssistantCitationChip save: the quote carries the comment and the caret returns after it. */
const saveCitationComment = ($: ComposerStep) => {
  const open = $.model.citationComment;
  const next = open === null ? null : withCitationComment($.model.draft, open.start, open.draft);
  return next === null
    ? $.evolve({ citationComment: null })
    : writeDraft($, next.text, next.cursor, { placeCaret: true }).evolve({ citationComment: null });
};

const caretAfter = (text: string, end: number) => (text[end] === " " ? end + 1 : end);

/** apps/web's addPreviewAnnotation: the draft cites the annotation and sends its record. */
const citeAnnotation = ($: ComposerStep, annotation: PreviewAnnotationContextRecord) => {
  const reference = `${formatComposerContextReference(annotation)} `;
  const current = $.model.draft;
  const next =
    current.trim().length === 0 ? reference : `${current.replace(/\s+$/, "")} ${reference}`;
  return writeDraft($, next, next.length).evolve({
    panel: "none",
    annotations: (list) => [
      ...list.filter((entry) => entry.contextId !== annotation.contextId),
      annotation,
    ],
  });
};

type LandedAttachment = {
  readonly attachment: UploadedAttachment;
  readonly previewUrl: string | null;
  /** An image's prepared bytes, which the draft keeps to upload it again. */
  readonly dataUrl?: string | null;
  readonly inlineChip: boolean;
  readonly annotation?: string | null;
  readonly dedupKey?: string | null;
  readonly replaces?: ReadonlyArray<string>;
  readonly later?: ReadonlyArray<string>;
};

/**
 * Adds uploaded attachments to the draft, with references at the caret for those that take one.
 * `fields` are set in the same step, such as the upload queue they came from.
 */
const landAttachments = (
  $: ComposerStep,
  landed: ReadonlyArray<LandedAttachment>,
  fields: Partial<Pick<ComposerModel, "pending" | "uploading">>,
  /** Chips of staged files that left without landing. */
  drop: ReadonlySet<string> = new Set(),
  /** Chips of a repeat the draft did not take, pointed at the copy it holds. */
  repoint: ReadonlyMap<string, string> = new Map(),
) => {
  const attachments = [...$.model.attachments];
  for (const { attachment, later } of landed) {
    const ahead =
      later === undefined ? -1 : attachments.findIndex((held) => later.includes(held.id));
    attachments.splice(ahead === -1 ? attachments.length : ahead, 0, attachment);
  }
  const previews = { ...$.model.previews };
  const screenshots = { ...$.model.screenshots };
  const imageKeys = { ...$.model.imageKeys };
  const imageBytes = { ...$.model.imageBytes };
  for (const { attachment, previewUrl, annotation, dedupKey, dataUrl } of landed) {
    if (dataUrl !== undefined && dataUrl !== null) imageBytes[attachment.id] = dataUrl;
    if (previewUrl !== null) previews[attachment.id] = previewUrl;
    if (annotation) screenshots[attachment.id] = annotation;
    if (dedupKey) imageKeys[attachment.id] = dedupKey;
  }
  const next = { ...fields, attachments, previews, screenshots, imageKeys, imageBytes };
  if (landed.length === 0 && drop.size === 0 && repoint.size === 0) return $.evolve(fields);
  // A staged file takes over its chips in the text: its own, or a rewound message's.
  const takeovers = new Map([
    ...repoint,
    ...landed.flatMap(({ attachment, replaces }) =>
      (replaces ?? []).map((contextId) => [contextId, attachmentReference(attachment)] as const),
    ),
  ]);
  // The caret moves with the chips it follows: a staged file's chip changes length as it lands.
  const rewritten =
    takeovers.size === 0 && drop.size === 0
      ? { text: $.model.draft, caret: $.model.cursor ?? $.model.draft.length }
      : replaceComposerContextReferencesWithCaret(
          $.model.draft,
          $.model.cursor ?? $.model.draft.length,
          (occurrence) =>
            drop.has(occurrence.contextId)
              ? ""
              : (takeovers.get(occurrence.contextId) ?? occurrence.source),
        );
  const draft = rewritten.text;
  const referenced = landed.filter((entry) => entry.inlineChip).map((entry) => entry.attachment);
  if (referenced.length === 0) {
    if (draft !== $.model.draft) {
      return writeDraft($, draft, rewritten.caret, {
        stored: { attachments, previews, imageBytes },
      }).evolve(next);
    }
    const persist = persistAttachments($, attachments, $.model.draft, previews, imageBytes);
    return $.evolve(next).run(...(persist === null ? [] : [persist]));
  }
  const inserted = insertAttachmentReferences(draft, rewritten.caret, referenced);
  return writeDraft($, inserted.text, inserted.cursor, {
    placeCaret: true,
    stored: { attachments, previews, imageBytes },
  }).evolve(next);
};

/** apps/web's foldPastedText: a long paste becomes a text file in place of the selection. */
const attachLongPaste = (
  $: ComposerStep,
  m: Messages,
  text: string,
  selection: { readonly start: number; readonly end: number },
) => {
  const target = intakeTarget($);
  if (target === "refused") return $.model;
  if (target === "question refused") return questionRefusedFiles($, m);
  // apps/web names a paste from the files its draft holds now, so a removed or sent chip's name
  // is free again.
  const question = target === "draft" ? null : questionTargetOf(target);
  const name = nextPastedTextFileName(
    question === null
      ? [
          // A queued message being edited keeps its attachments outside the draft.
          ...($.model.replacing?.existing ?? []).map((a) => a.name),
          ...$.model.attachments.map((a) => a.name),
          ...$.model.pending.map((entry) => entry.file.name),
        ]
      : $.model.questionAttachments
          .filter(
            (entry) =>
              entry.requestId === question.requestId && entry.questionId === question.questionId,
          )
          .map((entry) => entry.file.name),
  );
  const file = new File([text], name, { type: "text/plain;charset=utf-8" });
  if (question !== null) return attachToQuestion($, m, question, [file]);
  const cleared = replaceRange($.model.draft, selection.start, selection.end, "");
  const { fields, uploads } = intake($, m, [file], {
    pastedText: true,
    draft: cleared.text,
    cursor: cleared.cursor,
  });
  const step =
    selection.start === selection.end
      ? $.evolve({ cursor: selection.start })
      : writeDraft($, cleared.text, cleared.cursor);
  return step.evolve(fields).run(...uploads);
};

const PASTED_ATTACHMENT_FAILURES = {
  disconnected: msg("The environment it came from is not connected."),
  unreachable: msg("The environment it came from is not reachable right now."),
  unavailable: msg("The original attachment is no longer available."),
  download: msg("Downloading it from the source failed."),
} as const;

/**
 * The records the draft holds, as a copy of its chips carries them and a pasted copy of one finds
 * them again. Files still uploading have no id to copy yet.
 */
const draftContextRecords = (
  model: Pick<ComposerModel, "attachments" | "annotations" | "threadMentions" | "screenshots">,
  environmentId: EnvironmentId,
  reviewComments: ReadonlyArray<ReviewCommentContext>,
): ReadonlyArray<ComposerContextRecord> => {
  const { attachments, annotations, threadMentions, screenshots } = model;
  if (
    attachments.length === 0 &&
    annotations.length === 0 &&
    threadMentions.length === 0 &&
    reviewComments.length === 0
  ) {
    return [];
  }
  return [
    ...attachmentContextRecords("", attachments, attachments.map(attachmentContextId)),
    // An annotation names its screenshot, so a copy of its chip brings the picture too.
    ...annotations.map((record) => {
      if (record.kind !== "preview-annotation") return record;
      const screenshot = attachments.find((entry) => screenshots[entry.id] === record.contextId);
      return screenshot === undefined
        ? record
        : { ...record, screenshotContextId: attachmentContextId(screenshot) };
    }),
    ...reviewComments.map(reviewCommentContextRecord),
    ...threadMentions.map((mention) =>
      threadContextRecord(
        { environmentId: mention.environmentId ?? environmentId, threadId: mention.threadId },
        mention.title,
      ),
    ),
  ];
};

/**
 * apps/web's context paste: the copied records join the draft, the text naming them goes where
 * it was pasted (at the caret once the prompt has changed since), and the images and files are
 * read again from where they were copied, each holding the send until it lands.
 */
const pasteContext = (
  $: ComposerStep,
  prepared: Extract<ComposerMessage, { readonly _tag: "PreparedPastedContext" }>,
) => {
  const target = intakeTarget($);
  if (target === "refused") return $.model;
  if (target !== "draft") return pasteContextIntoAnswer($, prepared, target);
  const imported = importPastedContext({
    paste: {
      // A removed key line can take a file's chip with it; the file still lands behind the text.
      text: ensureInlineContextReferences(
        prepared.text,
        prepared.context.records.filter((record) => record.kind === "file"),
      ),
      context: prepared.context,
    },
    environmentId: $.props.environmentId,
    linked: new Set(prepared.linked),
    existing: new Map(
      draftContextRecords($.model, $.props.environmentId, $.reads.reviewComments).map((record) => [
        record.contextId,
        record,
      ]),
    ),
    ids: prepared.ids,
  });
  const current = $.model.draft;
  const caret = Math.min($.model.cursor ?? current.length, current.length);
  const at = current === prepared.draft ? prepared.selection : { start: caret, end: caret };
  const next = replaceRange(current, at.start, at.end, imported.text);
  const added = new Set(imported.annotations.map((record) => record.contextId));
  return writeDraft($, next.text, next.cursor, {
    placeCaret: true,
    ...(imported.reviewComments.length === 0
      ? {}
      : {
          reviewComments: [
            ...$.reads.reviewComments.filter(
              (comment) => !imported.reviewComments.some((entry) => entry.id === comment.id),
            ),
            ...imported.reviewComments,
          ],
        }),
  })
    .evolve({
      annotations: (list) => [
        ...list.filter((entry) => !added.has(entry.contextId)),
        ...imported.annotations,
      ],
      threadMentions: (list) =>
        imported.threadMentions.reduce((mentions, mention) => withMention(mention)(mentions), list),
      uploading: (count) => count + imported.attachments.length,
    })
    .run(
      ...imported.attachments.map((entry) =>
        ImportPastedAttachment.make({
          sourceEnvironmentId: prepared.context.source.environmentId,
          record: entry.record,
          contextId: entry.contextId,
          annotation: entry.annotation,
        }),
      ),
    );
};

/** Marks the downloads held for a question's answer as ended (apps/web's ended slot). */
const endQuestionImports = (target: QuestionTarget) => (list: ReadonlyArray<QuestionImport>) =>
  list.map((entry) =>
    entry.requestId === target.requestId && entry.questionId === target.questionId
      ? { ...entry, live: false }
      : entry,
  );

/**
 * apps/web's useComposerContextImport with a question open: the pasted text goes into the answer
 * and its images and files into the answer's attachments, each download holding a slot on the
 * question until it lands. An answer holds its files as tiles, so their chips leave the text.
 * Threads are not carried into an answer.
 */
const pasteContextIntoAnswer = (
  $: ComposerStep,
  prepared: Extract<ComposerMessage, { readonly _tag: "PreparedPastedContext" }>,
  progress: QuestionProgress | "question refused",
) => {
  const m = messagesFor($.reads.i18n.locale);
  const imported = importPastedContext({
    paste: { text: prepared.text, context: prepared.context },
    environmentId: $.props.environmentId,
    linked: new Set(),
    existing: new Map(
      draftContextRecords($.model, $.props.environmentId, $.reads.reviewComments).map((record) => [
        record.contextId,
        record,
      ]),
    ),
    ids: prepared.ids,
  });
  if (progress === "question refused") {
    return imported.attachments.length > 0 ? questionRefusedFiles($, m) : $.model;
  }
  if (!answerTyping(progress, $.props)) return $.model;
  const tiles = new Set(
    imported.attachments.flatMap((entry) => (entry.annotation === null ? [entry.contextId] : [])),
  );
  const text = replaceComposerContextReferences(imported.text, (reference) =>
    tiles.has(reference.contextId) ? "" : reference.source,
  );
  const current = progress.customAnswer;
  const caret = Math.min(progress.draft.cursor ?? current.length, current.length);
  const at = current === prepared.draft ? prepared.selection : { start: caret, end: caret };
  const next = replaceRange(current, at.start, at.end, text);
  const added = new Set(imported.annotations.map((record) => record.contextId));
  const target = questionTargetOf(progress);
  return $.evolve({
    questionDraft: typeAnswer(progress, next.text, next.cursor),
    // apps/web keeps a pasted thread chip's record for the answer, which sends it as a link.
    threadMentions: (list) =>
      imported.threadMentions.reduce((mentions, mention) => withMention(mention)(mentions), list),
    annotations: (list) => [
      ...list.filter((entry) => !added.has(entry.contextId)),
      ...imported.annotations,
    ],
    questionImports: (list) => [
      ...list,
      ...imported.attachments.map((entry) => ({
        contextId: entry.contextId,
        ...target,
        live: true,
      })),
    ],
  }).run(
    ...imported.attachments.map((entry) =>
      ImportPastedAttachment.make({
        sourceEnvironmentId: prepared.context.source.environmentId,
        record: entry.record,
        contextId: entry.contextId,
        annotation: entry.annotation,
      }),
    ),
    focusPrompt(),
  );
};

/**
 * A pasted file downloaded for a question's answer lands there while its slot is live and the
 * question is still asked; otherwise it lands nowhere.
 */
const landQuestionImport = ($: ComposerStep, held: QuestionImport, file: File) =>
  !held.live || $.props.pendingQuestion?.requestId !== held.requestId
    ? $.evolve({ questionImports: (list) => list.filter((entry) => entry !== held) })
    : attachToQuestion($, messagesFor($.reads.i18n.locale), held, [file], held);

const heldQuestionImport = ($: ComposerStep, contextId: string) =>
  $.model.questionImports.find((entry) => entry.contextId === contextId);

const pasteTooLarge = ($: ComposerStep, m: Messages, reason: "message" | "attachment") =>
  $.send(
    Toast.Owner,
    Toast.add({
      id: "composer-paste-too-large",
      variant: "error",
      ...(reason === "message"
        ? {
            title: m(msg("Pasted text is too large for this message")),
            description: m(msg("Remove some text or an attachment, then paste again.")),
          }
        : {
            title: m(msg("Pasted text is too large to attach")),
            description: m(
              msg("Reduce the clipboard contents or save a smaller excerpt as a file."),
            ),
          }),
    }),
  );

/**
 * The largest pasted text the draft can take as a file now: null when it is full or the server
 * takes no files, so a long paste stays text.
 */
const pasteAttachLimit = (
  model: Pick<ComposerView, "attachments" | "pending" | "catalog">,
): number | null =>
  model.attachments.length + model.pending.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ? null
    : fileAttachmentStagingLimit(
        model.catalog === null ? undefined : model.catalog.fileAttachmentMaxBytes,
      );

/** apps/web: rich text after a divider or a closed code block starts on the next line. */
const continuationBreak = ($: ComposerStep, text: string) =>
  viewOf($).settings.richText &&
  openQuestion($.model, $.props)?.question.initialAnswer === undefined &&
  !/^\r?\n/.test(text) &&
  endsWithDividerOrClosedCodeBlock($.model.draft)
    ? "\n"
    : "";

/** apps/web's pasteTextAtEnd: a paste from outside the prompt goes at its end, folded when long. */
const pasteAtEnd = ($: ComposerStep, m: Messages, text: string, asText: boolean) => {
  if (text.length === 0) return $.model;
  if (!asText) {
    const taken = takeKeysPastedAtEnd($, m, text);
    if (taken !== null) return taken;
  }
  const end = $.model.draft.length;
  switch (
    pasteDecision({
      text,
      asText,
      valueLength: end,
      selection: { start: end, end },
      attachLimit: pasteAttachLimit(viewOf($)),
    })
  ) {
    case "attach":
      return attachLongPaste($, m, text, { start: end, end });
    case "too-large-for-message":
      return pasteTooLarge($, m, "message");
    case "too-large-to-attach":
      return pasteTooLarge($, m, "attachment");
    case "inline": {
      const next = $.model.draft + continuationBreak($, text) + text;
      return writeDraft($, next, next.length, { placeCaret: true });
    }
  }
};

/** The thread pasted keys are kept for: the composer's, or the draft's minted one. */
const secretThreadOf = (props: ComposerProps) => props.threadId ?? props.previewFiles?.threadId;

/** apps/web's canStorePastedSecrets and the secret request a lone pasted key can fill. */
const secretPasteOf = (props: ComposerProps) => {
  const threadId = secretThreadOf(props);
  const operate = props.previewFiles?.operate === true && threadId !== undefined;
  return {
    store: operate && props.storesPastedSecrets === true,
    requestScope: operate ? secretRequestScope(props.environmentId, threadId) : null,
  };
};

const pendingKeysOwner = (props: ComposerProps) => storageKeyOf(props) ?? "";

const savedKeyNames = (text: string) => pastedSecretReferenceFiles(text).map((ref) => ref.name);

const DUPLICATE_KEYS_BLOCK = msg("Resolve duplicate key names before sending.");
const PENDING_KEYS_BLOCK = msg("Secure or remove pending keys before sending.");

/** apps/web's attachmentBlockReason for pending keys. */
const pendingKeysBlockReason = (keys: PendingKeys, draft: string) =>
  keys.length === 0
    ? null
    : hasDuplicateKeyNames(keys, savedKeyNames(draft))
      ? DUPLICATE_KEYS_BLOCK
      : PENDING_KEYS_BLOCK;

const setPendingKeys = ($: ComposerStep, next: PendingKeys) =>
  DraftPendingKeys.set(pendingKeysOwner($.props), next);

/** apps/web's offerToStorePastedSecret toast while a question needs its options picked first. */
const keysNeedSelection = ($: ComposerStep) => {
  const question = openQuestion($.model, $.props);
  return (
    question !== null &&
    question.question.multiSelect === true &&
    question.question.required === true &&
    question.question.minSelections !== undefined
  );
};

const keysNeedSelectionToast = (m: Messages) =>
  Toast.add({
    id: "composer-pending-keys-need-selection",
    variant: "info",
    title: m(
      msg(
        "This answer requires a selection. Review the pasted keys in your draft after answering.",
      ),
    ),
  });

/**
 * apps/web's offerToStorePastedSecret: keys join the draft's list, out of its text, and `rest`
 * (the paste without them) goes at the end of the draft.
 */
const addPastedKeys = (
  $: ComposerStep,
  keys: ReadonlyArray<DetectedKey>,
  rest: string,
  m: Messages,
) => {
  const step = (
    rest ? appendWithBoundary($, rest) : writeDraft($, $.model.draft, $.model.draft.length, {})
  ).run(setPendingKeys($, appendPendingKeys($.reads.pendingKeys, keys)));
  return keysNeedSelection($) ? step.send(Toast.Owner, keysNeedSelectionToast(m)) : step;
};

/** A paste from outside the prompt: keys leave it as for a paste into it; null when it holds none. */
const takeKeysPastedAtEnd = ($: ComposerStep, m: Messages, text: string) => {
  const detected = detectPastedSecrets(text);
  if (detected === null) return null;
  const { store, requestScope } = secretPasteOf($.props);
  const [first] = detected.secrets;
  if (
    requestScope !== null &&
    first !== undefined &&
    detected.secrets.length === 1 &&
    !detected.text &&
    fillPendingSecretRequest(requestScope, first.value)
  ) {
    return $.model;
  }
  if (!store) return null;
  const keys = detected.secrets.map((key) => ({
    name: key.name,
    value: Redacted.make(key.value),
    text: Redacted.make(key.text),
  }));
  return addPastedKeys($, keys, detected.text, m).run(focusPrompt());
};

/** apps/web's insertComposerTextAtEnd with `ensureLeadingBoundary`. */
const appendWithBoundary = ($: ComposerStep, text: string) => {
  const draft = $.model.draft;
  const next = `${draft}${draft.length > 0 && !/\s$/.test(draft) ? " " : ""}${text}`;
  return writeDraft($, next, next.length, { placeCaret: true });
};

const pendingKeyMessages = {
  // A paste into the prompt inserts its own rest.
  PastedSecrets: ($: ComposerStep, { keys }: { readonly keys: ReadonlyArray<DetectedKey> }) => {
    const step = $.run(setPendingKeys($, appendPendingKeys($.reads.pendingKeys, keys)));
    return keysNeedSelection($)
      ? step.send(Toast.Owner, keysNeedSelectionToast(messagesFor($.reads.i18n.locale)))
      : step;
  },
  PressedRemoveKey: ($: ComposerStep, { id }: { readonly id: number }) =>
    $.run(
      setPendingKeys(
        $,
        $.reads.pendingKeys.filter((key) => key.id !== id),
      ),
    ),
  PressedPasteKeyAsIs: ($: ComposerStep, { id }: { readonly id: number }) => {
    const keys = $.reads.pendingKeys;
    const item = keys.find((key) => key.id === id);
    if (item === undefined) return $.model;
    return appendWithBoundary($, Redacted.value(item.text)).run(
      setPendingKeys(
        $,
        keys.filter((key) => key.id !== id),
      ),
    );
  },
  RenamedKey: ($: ComposerStep, { id, name }: { readonly id: number; readonly name: string }) =>
    $.run(
      setPendingKeys(
        $,
        $.reads.pendingKeys.map((key) => (key.id === id ? { ...key, name } : key)),
      ),
    ),
  // The saved reference, or the earlier pending key, of the same name gives way to this one.
  PressedReplaceKey: ($: ComposerStep, { id }: { readonly id: number }) => {
    const keys = $.reads.pendingKeys;
    const item = keys.find((key) => key.id === id);
    if (item === undefined) return $.model;
    const saved = pastedSecretReferenceFiles($.model.draft).find((ref) => ref.name === item.name);
    if (saved !== undefined) {
      const next = $.model.draft.slice(0, saved.start) + $.model.draft.slice(saved.end);
      return writeDraft($, next, saved.start, { placeCaret: true });
    }
    const original = keys.find((key) => key.name === item.name);
    return original !== undefined && original.id !== id
      ? $.run(
          setPendingKeys(
            $,
            keys.filter((key) => key.id !== original.id),
          ),
        )
      : $.model;
  },
  PressedSecureKeys: ($: ComposerStep) => {
    const secure = secureKeysCommand($, $.reads.pendingKeys, null);
    return secure === null ? $.model : $.evolve(secure.fields).run(...secure.commands);
  },
  StoredKeys: (
    $: ComposerStep,
    {
      owner,
      saved,
      failed,
      detail,
      insertAt,
    }: {
      readonly owner: string;
      readonly saved: ReadonlyArray<{ readonly key: PendingKey; readonly file: string }>;
      readonly failed: boolean;
      readonly detail: string | null;
      readonly insertAt: KeysInsertAt | null;
    },
  ) => {
    const queued = $.model.secureQueued;
    // The draft moved on (another draft, a renamed or removed key): nothing lands.
    const current = $.reads.pendingKeys;
    if (
      owner !== pendingKeysOwner($.props) ||
      saved.some(({ key }) => !current.some((entry) => samePendingKey(entry, key)))
    ) {
      return $.evolve({ securingKeys: false, secureQueued: null });
    }
    const live = new Set(savedKeyNames($.model.draft));
    const ready = saved.filter(({ key }) => !live.has(key.name));
    const inserted = new Set(ready.map(({ key }) => key.id));
    const left = current.filter((key) => !inserted.has(key.id));
    const references = `${ready.map(({ key, file }) => pastedSecretReference(key.name, file)).join(" ")} `;
    // `insertAt` places the references where the dialog opened, while the draft is unchanged.
    const placed =
      ready.length === 0
        ? $
        : (insertAt?.prompt === $.model.draft
            ? insertWithBoundary($, references, insertAt.at)
            : appendWithBoundary($, references)
          ).run(setPendingKeys($, left));
    // A key added while this save ran is saved right after it.
    const threadId = secretThreadOf($.props);
    const step =
      queued !== null && left.length > 0 && threadId !== undefined && !failed
        ? placed.evolve({ secureQueued: null }).run(
            StorePendingKeys.make({
              environmentId: $.props.environmentId,
              threadId,
              owner,
              keys: left,
              insertAt: queued.insertAt,
              locale: $.reads.i18n.locale,
            }),
          )
        : placed.evolve({ securingKeys: false, secureQueued: null });
    return failed
      ? step.send(
          Toast.Owner,
          Toast.add({
            id: "composer-secure-keys-failed",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(msg("Could not secure all keys. Try again.")),
            ...(detail === null ? {} : { description: detail }),
          }),
        )
      : step;
  },
  PressedAddSecret: ($: ComposerStep) => {
    const at = Math.min(
      $.model.draft.length,
      $.model.selection?.start ?? $.model.cursor ?? $.model.draft.length,
    );
    return $.evolve(addingSecretFields($, $.model.draft, at));
  },
  // apps/web's addSecret: an explicitly added key is secured right away, with any waiting beside it.
  AddedSecret: (
    $: ComposerStep,
    { name, secret }: { readonly name: string; readonly secret: AddedSecret },
  ) => {
    const adding = $.model.addingSecret;
    if (adding === null || adding.owner !== pendingKeysOwner($.props)) {
      return $.evolve({ addingSecret: null });
    }
    const key =
      "value" in secret
        ? { name, value: secret.value, text: secret.value }
        : {
            name,
            value: Redacted.make(secret.reference.reference),
            text: Redacted.make(secret.reference.reference),
            reference: secret.reference,
          };
    const keys = appendPendingKeys($.reads.pendingKeys, [key]);
    const secure = secureKeysCommand($, keys, adding.insertAt);
    return $.evolve({ addingSecret: null, ...secure?.fields }).run(
      setPendingKeys($, keys),
      ...(secure?.commands ?? []),
    );
  },
  ClosedAddSecret: ($: ComposerStep) => $.evolve({ addingSecret: null }).run(focusPrompt()),
};

/** apps/web's startAddingSecret: the dialog opens for this draft, its key going at `at`. */
const addingSecretFields = ($: ComposerStep, prompt: string, at: number) => ({
  addingSecret: {
    owner: pendingKeysOwner($.props),
    takenNames: [...savedKeyNames(prompt), ...$.reads.pendingKeys.map((key) => key.name)],
    insertAt: { prompt, at },
  },
});

/**
 * apps/web's secureKeys: stores `keys`, or, while a save runs, queues one to follow it. Null when
 * they cannot be stored here, or their names clash.
 */
const secureKeysCommand = ($: ComposerStep, keys: PendingKeys, insertAt: KeysInsertAt | null) => {
  const threadId = secretThreadOf($.props);
  if (
    keys.length === 0 ||
    threadId === undefined ||
    !secretPasteOf($.props).store ||
    hasDuplicateKeyNames(keys, savedKeyNames($.model.draft))
  ) {
    return null;
  }
  if ($.model.securingKeys) return { fields: { secureQueued: { insertAt } }, commands: [] };
  return {
    fields: { securingKeys: true },
    commands: [
      StorePendingKeys.make({
        environmentId: $.props.environmentId,
        threadId,
        owner: pendingKeysOwner($.props),
        keys,
        insertAt,
        locale: $.reads.i18n.locale,
      }),
    ],
  };
};

/** apps/web's insertComposerText at an offset with `ensureLeadingBoundary`. */
const insertWithBoundary = ($: ComposerStep, text: string, at: number) => {
  const draft = $.model.draft;
  // The inserted text's trailing space takes the place of one already there.
  const end = text.endsWith(" ") && draft[at] === " " ? at + 1 : at;
  const inserted = `${leadingBoundary(draft, at)}${text}`;
  const next = draft.slice(0, at) + inserted + draft.slice(end);
  return writeDraft($, next, at + inserted.length, { placeCaret: true });
};

/** A desktop capture's upload, which lands as soon as it finishes. */
const succeededUpload = (
  $: ComposerStep,
  {
    attachment,
    previewUrl,
    dataUrl,
    snapShotId,
  }: {
    readonly attachment: UploadedAttachment;
    readonly previewUrl: string | null;
    readonly dataUrl?: string | undefined;
    readonly snapShotId?: string | undefined;
  },
) => {
  const earlier = new Set(
    $.model.snapShotLandings.find((landing) => landing.id === snapShotId)?.earlier,
  );
  return landAttachments(
    $,
    [{ attachment, previewUrl, inlineChip: true, dataUrl: dataUrl ?? null }],
    {
      uploading: Math.max(0, $.model.uploading - 1),
      // apps/web: a tile staged before the capture still lands ahead of it.
      ...(earlier.size === 0
        ? {}
        : {
            pending: $.model.pending.map((entry) =>
              earlier.has(entry.id)
                ? { ...entry, later: [...(entry.later ?? []), attachment.id] }
                : entry,
            ),
          }),
    },
  );
};

/**
 * Lands the uploaded tiles at the front of `pending`: one still uploading holds back those picked
 * after it, and a failed one holds back nothing. A repeat of an image the draft has is dropped.
 */
const flushPending = (
  $: ComposerStep,
  m: Messages,
  pending: ReadonlyArray<PendingAttachment>,
  uploading: number,
  dropped: ReadonlyArray<string> = [],
) => {
  const landing: Array<LandedAttachment & { readonly pastedText: boolean }> = [];
  const gone = new Set<string>();
  const drop = new Set(dropped);
  const held = new Map(
    $.model.attachments.flatMap((attachment) => {
      const key = $.model.imageKeys[attachment.id];
      return key === undefined ? [] : [[key, attachment] as const];
    }),
  );
  const duplicates: Array<string> = [];
  // apps/web points a re-pasted image's or file's chip at the one the draft holds, so both
  // chips work; a same-size edit has other bytes and lands as its own copy.
  const repoint = new Map<string, string>();
  for (const entry of pending) {
    if (entry.status === "failed") continue;
    if (entry.uploaded === null) break;
    gone.add(entry.id);
    const copyOf = entry.dedupKey === null ? undefined : held.get(entry.dedupKey);
    if (copyOf !== undefined) {
      drop.add(pendingChipId(entry));
      for (const contextId of entry.replaces) repoint.set(contextId, attachmentReference(copyOf));
      duplicates.push(entry.id);
      continue;
    }
    if (entry.dedupKey !== null) held.set(entry.dedupKey, entry.uploaded);
    landing.push({
      // apps/web marks a long paste's file, so the timeline names it as pasted text.
      attachment: entry.pastedText
        ? { ...entry.uploaded, source: { _tag: "pasted-text" as const } }
        : entry.uploaded,
      previewUrl: entry.previewUrl,
      dataUrl: entry.dataUrl,
      inlineChip: entry.inlineChip,
      annotation: entry.annotation,
      dedupKey: entry.dedupKey,
      pastedText: entry.pastedText,
      replaces: entry.replaces,
      ...(entry.later === undefined ? {} : { later: entry.later }),
    });
  }
  // A tile still waiting names those it goes ahead of; one that lands takes its uploaded id.
  const landedIds = new Map(
    pending.flatMap((entry) =>
      gone.has(entry.id) && entry.uploaded !== null ? [[entry.id, entry.uploaded.id] as const] : [],
    ),
  );
  const waiting = pending.flatMap((entry) =>
    gone.has(entry.id)
      ? []
      : [
          entry.later === undefined || landedIds.size === 0
            ? entry
            : { ...entry, later: entry.later.map((id) => landedIds.get(id) ?? id) },
        ],
  );
  const step = landAttachments($, landing, { pending: waiting, uploading }, drop, repoint).run(
    // apps/web adds no copy of an image the draft holds: its upload is released.
    ...duplicates.map((id) =>
      ReleaseUpload.make({ id, environmentId: $.props.environmentId, uploaded: false }),
    ),
  );
  const pasted = landing.find((entry) => entry.pastedText);
  if (pasted === undefined) return step;
  const size = formatAttachmentSize(pasted.attachment.sizeBytes, m, localeOf(m));
  return step.send(
    Toast.Owner,
    Toast.add({
      id: `composer-pasted-text-${pasted.attachment.id}`,
      variant: "info",
      title: m(msg`Large paste attached as ${{ name: pasted.attachment.name }}`),
      // apps/web: the paste-as-text keys are not suggested while another command has them.
      description: pasteAsTextShortcutTaken(viewOf($), $.props)
        ? size
        : m(
            msg`${{ size }} · Use ${{ shortcut: MOD_LABEL === "⌘" ? "⌘⇧V" : "Ctrl+Shift+V" }} to keep a large paste inline.`,
          ),
    }),
  );
};

/** Whether the keymap gives the browser's paste-as-text keys (Mod+Shift+V) to a command here. */
const pasteAsTextShortcutTaken = (model: ComposerView, props: ComposerProps) => {
  const mac = isMacPlatform(currentPlatform());
  const press = { key: "v", code: "KeyV", meta: mac, ctrl: !mac, alt: false, shift: true };
  return resolveComposerCommand({ ...press, editable: true }, model, props, true) !== null;
};

const succeededPendingUpload = (
  $: ComposerStep,
  m: Messages,
  pendingId: string,
  payload: {
    readonly attachment: UploadedAttachment;
    readonly previewUrl: string | null;
    readonly dedupKey?: string | undefined;
    readonly dataUrl?: string | undefined;
  },
) =>
  flushPending(
    $,
    m,
    $.model.pending.map((entry) =>
      entry.id === pendingId
        ? {
            ...entry,
            uploaded: payload.attachment,
            previewUrl: payload.previewUrl,
            dedupKey: payload.dedupKey ?? null,
            // A read that had not finished yet leaves the bytes the upload read.
            dataUrl: entry.dataUrl ?? (entry.type === "image" ? (payload.dataUrl ?? null) : null),
          }
        : entry,
    ),
    Math.max(0, $.model.uploading - 1),
  );

const uploadingPendingIds = ($: ComposerStep) =>
  $.model.pending.flatMap((entry) => (entry.status === "uploading" ? [entry.id] : []));

const endSnapShotLanding = ($: ComposerStep, id: string | undefined) =>
  id === undefined || !$.model.snapShotLandings.some((landing) => landing.id === id)
    ? $.model
    : $.evolve({ snapShotLandings: (list) => list.filter((landing) => landing.id !== id) });

const sendArmed = ($: ComposerStep) => $.model.sendAfterUpload && $.model.uploading === 0;

type MenuQuestion = NonNullable<ReturnType<typeof menuSource>>["question"];

// apps/web: a pick while the agent asks goes in the answer the prompt holds.
const writeMenuSource = ($: ComposerStep, answer: MenuQuestion, text: string, cursor: number) =>
  answer === null
    ? editPrompt($, text, cursor)
    : $.evolve({
        questionDraft: typeAnswer(answer, text, cursor),
        menuIndex: 0,
        menuHovered: false,
        dismissedTrigger: null,
        caretClosedTrigger: null,
        continuedTrigger: null,
      }).run(focusPrompt());

const questionKeyOf = (answer: MenuQuestion) =>
  answer === null ? null : `${answer.pending.requestId}:${answer.question.id}`;

/**
 * apps/web's insertSkillText: the instructions replace `:skill` only while the text, caret and
 * question are as they were when it was picked.
 */
const landSkillText = ($: ComposerStep, instructions: string | null) => {
  const read = $.model.skillTextRead;
  if (read === null) return $.model;
  const source = menuSource($.model, $.props);
  if (
    source === null ||
    source.text !== read.text ||
    source.cursor !== read.rangeEnd ||
    questionKeyOf(source.question) !== read.question
  ) {
    return $.evolve({ skillTextRead: null });
  }
  if (instructions === null) {
    const m = messagesFor($.reads.i18n.locale);
    return $.evolve({ skillTextRead: null }).send(
      Toast.Owner,
      Toast.add({
        id: "composer-skill-text-unreadable",
        variant: "error",
        title: m(
          msg("Couldn't insert skill instructions. Choose a complete, readable local skill file."),
        ),
      }),
    );
  }
  const next = replaceRange(read.text, read.rangeStart, read.rangeEnd, `${instructions}\n`);
  return writeMenuSource($, source.question, next.text, next.cursor).evolve({
    skillTextRead: null,
  });
};

/**
 * apps/web's settleTrigger: once an `@` search past a space has results, they tell a name typed
 * on (searched in full) from prose after an unpicked mention (the search ends).
 */
const settleSearch = (
  $: ComposerStep,
  queries: MenuQueries,
  results: Partial<Pick<ComposerModel, "fileResults" | "threadResults" | "projectResults">>,
) => {
  const { trigger, settledTrigger } = menuStateOf({ ...viewOf($), ...results }, $.props, queries);
  if (trigger === null || settledTrigger === trigger || $.model.continuedTrigger === null) {
    return $.evolve(results);
  }
  const source = menuSource($.model, $.props);
  const { commands, fields } =
    settledTrigger === null || source === null
      ? { commands: [], fields: {} }
      : triggerSearches($, source.text, source.cursor, settledTrigger);
  return $.evolve({ ...results, continuedTrigger: settledTrigger, ...fields }).run(...commands);
};

const applyMenuItem = ($: ComposerStep, item: ComposerMenuItem, queries: MenuQueries) => {
  const { trigger } = menuStateOf(viewOf($), $.props, queries);
  const source = menuSource($.model, $.props);
  if (!trigger || source === null) return $.model;
  const write = (text: string, cursor: number) => writeMenuSource($, source.question, text, cursor);
  const replace = (replacement: string) => {
    const next = replaceRange(source.text, trigger.rangeStart, trigger.rangeEnd, replacement);
    return write(next.text, next.cursor);
  };
  switch (item.kind) {
    case "path":
      return replace(`${serializeComposerFileLink(item.path)} `);
    case "skill":
      if (source.text[trigger.rangeStart] !== ":") return replace(`$${item.name} `);
      // apps/web: `:skill` puts the skill file's instructions in the text, once they are read.
      return $.model.skillTextRead !== null || $.model.previewFilesPending
        ? $.model
        : $.evolve({
            skillTextRead: {
              text: source.text,
              rangeStart: trigger.rangeStart,
              rangeEnd: trigger.rangeEnd,
              question: questionKeyOf(source.question),
            },
          }).run(
            ReadSkillText.make({
              environmentId: $.props.environmentId,
              cwd: $.props.cwd,
              path: item.path,
            }),
          );
    case "model":
      return replace(`${formatComposerModelMention(item.provider, item.model)} `);
    case "pull-request":
      return replace(`${pullRequestLink(item.pullRequest)} `);
    case "thread": {
      const mention = { threadId: item.threadId, title: item.label };
      return replace(threadReference($.props.environmentId, mention)).evolve({
        threadMentions: withMention(mention),
      });
    }
    // apps/web: one record per machine, which the message sends so the agent can link or work there.
    case "environment": {
      const record = environmentContextRecord(item.environmentId, item.label);
      return replace(`${formatComposerContextReference(record)} `).evolve({
        annotations: (list) => [
          ...list.filter((entry) => entry.contextId !== record.contextId),
          record,
        ],
      });
    }
    case "provider-command":
      if (item.name === USAGE_LIMITS_COMMAND.name && usageLimitsOffered($)) {
        const cleared = replaceRange(source.text, trigger.rangeStart, trigger.rangeEnd, "");
        const step = write(cleared.text, cleared.cursor);
        return usageLimitsAvailable($)
          ? step.run(ReadUsageLimitsClock.make())
          : step
              .evolve({ usageLimits: null })
              .send(Toast.Owner, usageLimitsUnavailable(messagesFor($.reads.i18n.locale)));
      }
      return replace(`/${item.name} `);
    case "builtin": {
      if (item.command === "secret") {
        if (source.question !== null) return $.model;
        const cleared = replaceRange(source.text, trigger.rangeStart, trigger.rangeEnd, "");
        // The key goes where `/secret` was typed.
        return write(cleared.text, cleared.cursor).evolve(
          addingSecretFields($, cleared.text, trigger.rangeStart),
        );
      }
      if (item.command === "side" || item.command === "btw") {
        return $.props.sideChatDisabledReason ? $.model : replace(`/${item.command} `);
      }
      if (item.command === "fork") {
        return source.question === null
          ? requestFork($, source.text, trigger.rangeStart, trigger.rangeEnd)
          : $.model;
      }
      const cleared = replaceRange(source.text, trigger.rangeStart, trigger.rangeEnd, "");
      const step = write(cleared.text, cleared.cursor);
      switch (item.command) {
        case "model":
          return step.evolve({ panel: "model", modelQuery: "" });
        case "clear":
          return step
            .evolve({ freshSession: true })
            .emit(ComposerEvents.ChangedFreshSession({ armed: true }));
        case "wrapped":
          return step.run(openWrapped);
      }
    }
  }
};

/** `/side` where side chats are unavailable: the text stays and a toast says why (apps/web). */
const blockedSideChat = ($: ComposerStep) =>
  $.props.sideChatDisabledReason !== undefined &&
  canSendDirectly($.props) &&
  parseSideChatCommand($.model.draft.trim()) !== null
    ? $.props.sideChatDisabledReason
    : null;

/**
 * apps/web: `/side` typed as a question's answer starts a side chat instead of answering. Where
 * side chats are unavailable the text stays a literal answer.
 */
const sideChatFromAnswer = ($: ComposerStep, question: QuestionProgress, m: Messages) => {
  const threadId = $.props.threadId;
  if (
    threadId === undefined ||
    !canSendDirectly($.props) ||
    $.props.sideChatDisabledReason !== undefined ||
    !answerTyping(question, $.props)
  ) {
    return null;
  }
  const text = question.customAnswer;
  const side = parseSideChatCommand(text.trim());
  if (side === null) return null;
  if ($.props.isSending) return $.send(Toast.Owner, stillSending(m));
  // The answer's files and the draft's context would go to the question, not the side chat.
  if (
    requestAttachments($.model, question).length > 0 ||
    $.model.replyTo !== null ||
    draftContextRecords($.model, $.props.environmentId, $.reads.reviewComments).length > 0
  ) {
    return $.send(
      Toast.Owner,
      Toast.add({
        id: "composer-side-chat",
        variant: "warning",
        title: m(msg("Side chat not started")),
        description: m(msg("Remove the attachments and context, then send it again.")),
      }),
    );
  }
  const catalogModel = findCatalogModel(viewOf($).catalog, $.props.provider, $.props.model);
  return $.run(
    StartSideChat.make({
      input: {
        threadId,
        text: side.prompt,
        provider: $.props.provider,
        model: $.props.model,
        modelOptions: [...explicitSelections(catalogModel, optionsFor($.model, $.props))],
        attachments: [],
        dispatchMode: "auto",
        freshContext: false,
        threadMentions: [],
        compactFirst: false,
      },
      runtimeMode: effectiveRuntimeMode($.model, $.props),
      locale: $.reads.i18n.locale,
      answer: { requestId: question.pending.requestId, questionId: question.question.id, text },
    }),
  );
};

type SendVariant = "background" | "newThread" | "next" | undefined;

/** The composer's thread as a toast scope (`scopedThreadKey`); null on a new-thread draft. */
const threadScopeOf = (props: ComposerProps) =>
  props.threadId === undefined
    ? null
    : scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId });

/**
 * apps/web's placeLinkedPrompt and warnAboutHiddenCharacters. The draft's text becomes the prompt
 * without moving focus or the caret.
 */
const placeLinkedPrompt = ($: ComposerStep, m: Messages, text: string, replace: boolean) => {
  const existing = $.model.draft;
  const scope = threadScopeOf($.props);
  const readyId = linkedPromptReadyToastId(scope);
  // apps/web asks before replacing anything else the draft holds, an image still preparing too.
  if (
    !replace &&
    ((existing.trim().length > 0 && existing !== text) || draftHoldsMoreThanText($.model))
  ) {
    const ready: Toast.ToastInput = {
      id: readyId,
      variant: "info",
      title: m(msg("Linked prompt ready")),
      description: m(msg("This thread already has a draft. Replace it with the linked prompt?")),
      timeout: 0,
    };
    // apps/web: its Replace draft shows only in the thread it replaces the draft of.
    return scope === null
      ? $.send(Toast.Owner, Toast.add(ready))
      : $.send(Toast.ScopedOwner, Toast.addScoped(scope, ready));
  }
  const caret = Math.min($.model.cursor ?? text.length, text.length);
  const placed = draftHoldsMoreThanText($.model)
    ? replaceDraftContent($, text, caret)
    : writeDraft($, text, caret);
  return (
    scope === null
      ? placed.send(Toast.Owner, Toast.close(readyId))
      : placed.send(Toast.ScopedOwner, Toast.closeScoped(readyId))
  ).send(
    Toast.Owner,
    Toast.add({
      id: "composer-linked-prompt-added",
      variant: "info",
      title: m(msg("Prompt added from a link")),
      description: m(msg("Read it before you send.")),
    }),
  );
};

const draftHoldsMoreThanText = (model: ComposerModel) =>
  model.attachments.length > 0 ||
  model.pending.length > 0 ||
  model.reattach.length > 0 ||
  model.annotations.length > 0 ||
  model.threadMentions.length > 0;

/**
 * apps/web's discardComposerDraftContent before placing `text`: the draft's files and context go
 * now, with no undo; their uploads were already started, so they are released.
 */
const replaceDraftContent = ($: ComposerStep, text: string, caret: number) => {
  const model = $.model;
  const release = [
    ...model.attachments.flatMap((attachment) => [
      ReleaseUpload.make({
        id: attachment.id,
        environmentId: $.props.environmentId,
        uploaded: true,
      }),
      ...releaseParkedUpload($, attachment.id),
    ]),
    ...model.pending.flatMap((entry) => [
      ReleaseUpload.make({ id: entry.id, environmentId: $.props.environmentId, uploaded: false }),
      ...releaseParkedUpload($, entry.id),
    ]),
    ...[
      ...Object.values(model.previews),
      ...Object.values(model.fullImages),
      ...model.pending.flatMap((entry) => (entry.previewUrl === null ? [] : [entry.previewUrl])),
    ].flatMap((url) => (url.startsWith("blob:") ? [RevokePreview.make({ url })] : [])),
  ];
  return writeDraft($, text, caret, { stored: { attachments: [], previews: {} } })
    .evolve({
      attachments: [],
      previews: {},
      fullImages: {},
      imageBytes: {},
      parkedUploads: {},
      pending: [],
      uploading: 0,
      sendAfterUpload: false,
      screenshots: {},
      imageKeys: {},
      reattach: [],
      annotations: [],
      threadMentions: [],
      previewing: null,
    })
    .run(...release);
};

/** apps/web's warnAboutHiddenCharacters. */
const hiddenCharactersWarning = (m: Messages, count: number) =>
  Toast.add({
    id: "composer-linked-prompt-hidden",
    variant: "warning",
    title: m(msg("This prompt had hidden characters, it may be malicious")),
    description: m(
      msg`${plural(
        { count },
        {
          one: part`T3 Code removed ${{ count }} hidden character. Read the prompt before you send it.`,
          other: part`T3 Code removed ${{ count }} hidden characters. Read the prompt before you send it.`,
        },
      )}`,
    ),
    timeout: 0,
  });

/** apps/web throws these to the app; here they toast, as nothing else would show them. */
const appMessageFailed = ($: ComposerStep, m: Messages, message: string | null) =>
  $.send(
    Toast.Owner,
    Toast.add({
      id: "composer-app-message",
      variant: "error",
      title:
        message === null
          ? m(msg("Messages from apps need a started thread."))
          : m(msg("Could not send the app's message.")),
      ...(message === null ? {} : { description: message }),
    }),
  );

/** apps/web's onAdvanceActivePendingUserInput: the next question, or the answers once all have one. */
const advanceQuestion = ($: ComposerStep, progress: QuestionProgress) => {
  if (!progress.pending.canRespond || $.props.answeringQuestion === true) return $.model;
  // apps/web: the answers wait for a question's dictation still on its way.
  if (progress.isLast && dictating($.model) && $.model.voiceQuestion !== null) return $.model;
  if (!progress.isLast) {
    return progress.canAdvance
      ? $.evolve({ questionDraft: moveToQuestion(progress, progress.draft.index + 1) })
      : $.model;
  }
  if (progress.answers === null) return $.model;
  const files = requestAttachments($.model, progress);
  const attachments: Record<string, Array<UploadedAttachment>> = {};
  for (const entry of files) {
    if (entry.uploaded === null) {
      return $.evolve({
        uploadError:
          limitHeldError($.model, files) ??
          files.find((file) => file.reattach !== undefined)?.error ??
          messagesFor($.reads.i18n.locale)(
            msg("Wait for attachments to finish uploading, or remove failed uploads."),
          ),
      });
    }
    (attachments[entry.questionId] ??= []).push(entry.uploaded);
  }
  return $.evolve({ questionDraft: progress.draft }).emit(
    ComposerEvents.AnsweredQuestion({
      requestId: progress.pending.requestId,
      answers: projectQuestionAnswers(
        progress.answers,
        draftContextRecords($.model, $.props.environmentId, $.reads.reviewComments),
      ),
      attachments,
    }),
  );
};

/**
 * apps/web's withdrawRestoredAnswer: an answer typed (or undone) back to text an option set aside
 * takes that text out of the draft again, so it is not sent twice.
 */
const withdrawRestoredAnswer = (
  $: ComposerStep,
  progress: QuestionProgress,
  value: string,
  cursor: number,
) => {
  const questionDraft = typeAnswer(progress, value, cursor);
  const entries = $.model.setAsideAnswers;
  const index = entries.findLastIndex(
    (entry) =>
      entry.requestId === progress.pending.requestId &&
      entry.questionId === progress.question.id &&
      entry.text.trim() === value.trim(),
  );
  const displaced = entries[index];
  if (displaced === undefined) return $.evolve({ questionDraft });
  const later = entries.slice(index + 1).map((entry) => entry.text);
  const next = withdrawDisplacedAnswer($.model.draft, displaced.text, later);
  const files = takeBackSetAsideFiles($.model, displaced);
  const fields = {
    questionDraft,
    setAsideAnswers: entries.filter((entry) => entry !== displaced),
    ...files,
  };
  if (files === null) {
    return next === $.model.draft ? $.evolve(fields) : writeDraft($, next, null).evolve(fields);
  }
  const stored = {
    attachments: files.attachments,
    previews: files.previews,
    files: draftFiles({ reattach: $.model.reattach, pending: files.pending }, next),
  };
  if (next !== $.model.draft) return writeDraft($, next, null, { stored }).evolve(fields);
  const key = persistKeyOf($);
  return $.evolve(fields).run(
    ...(key === null
      ? []
      : [
          PersistDraft.make({
            key,
            draft: storedDraft(
              next,
              stored.attachments,
              stored.previews,
              $.model.imageBytes,
              stored.files,
            ),
          }),
        ]),
  );
};

/** A question's file as the thread's draft stages it: a tile, with no chip in the text. */
const draftPendingOf = (entry: QuestionAttachment): PendingAttachment => ({
  id: entry.id,
  file: entry.file,
  type: entry.type,
  status: entry.status === "failed" ? "failed" : "uploading",
  error: entry.error,
  uploaded: entry.uploaded,
  previewUrl: entry.previewUrl,
  dedupKey: null,
  inlineChip: false,
  pastedText: false,
  annotation: null,
  replaces: [],
  dataUrl: entry.type === "image" ? (entry.dataUrl ?? null) : null,
  notSaved: false,
});

/**
 * apps/web's undo of a set-aside answer: the files that went to the thread's draft with its text
 * and are still there go back to the question, as they are now.
 */
const takeBackSetAsideFiles = (model: ComposerModel, entry: SetAsideAnswer) => {
  const back: Array<QuestionAttachment> = [];
  const staged = new Set<string>();
  const landed = new Set<string>();
  let inFlight = 0;
  for (const file of entry.attachments) {
    const pending = model.pending.find((candidate) => candidate.id === file.id);
    if (pending !== undefined) {
      staged.add(pending.id);
      if (pending.status === "uploading" && pending.uploaded === null) inFlight += 1;
      back.push({
        ...file,
        status:
          pending.status === "failed"
            ? "failed"
            : pending.uploaded === null
              ? "uploading"
              : "ready",
        error: pending.error,
        uploaded: pending.uploaded,
        previewUrl: pending.previewUrl,
      });
      continue;
    }
    const uploaded = file.uploaded;
    const attachment =
      uploaded === null ? undefined : model.attachments.find((a) => a.id === uploaded.id);
    if (attachment === undefined) continue;
    landed.add(attachment.id);
    back.push({
      ...file,
      status: "ready",
      error: null,
      uploaded: attachment,
      previewUrl: model.previews[attachment.id] ?? file.previewUrl,
    });
  }
  if (back.length === 0) return null;
  return {
    questionAttachments: [...model.questionAttachments, ...back],
    pending: model.pending.filter((candidate) => !staged.has(candidate.id)),
    uploading: Math.max(0, model.uploading - inFlight),
    attachments: model.attachments.filter((attachment) => !landed.has(attachment.id)),
    previews: Object.fromEntries(Object.entries(model.previews).filter(([id]) => !landed.has(id))),
  };
};

/** A set-aside file that finished uploading in the thread's draft, so undo can find it there. */
const noteSetAsideUpload = (
  $: ComposerStep,
  pendingId: string,
  uploaded: UploadedAttachment,
  previewUrl: string | null,
) =>
  $.model.setAsideAnswers.some((entry) => entry.attachments.some((file) => file.id === pendingId))
    ? $.evolve({
        setAsideAnswers: (entries) =>
          entries.map((entry) => ({
            ...entry,
            attachments: entry.attachments.map((file) =>
              file.id === pendingId
                ? { ...file, status: "ready" as const, error: null, uploaded, previewUrl }
                : file,
            ),
          })),
      })
    : $.model;

/**
 * Question files into the thread's draft with `text`, as apps/web's moveDraftAttachments: a copy
 * of an image the draft holds is released, and so is one past the draft's room, named in a toast.
 */
const questionFilesIntoDraft = (
  $: ComposerStep,
  files: ReadonlyArray<QuestionAttachment>,
  text: string,
) => {
  const room = Math.max(0, composerRoom($.model));
  const keys = new Set(Object.values($.model.imageKeys));
  const copies = files.filter((entry, index) => {
    if (index >= room) return true;
    if (entry.status !== "ready" || entry.dedupKey === undefined) return false;
    if (keys.has(entry.dedupKey)) return true;
    keys.add(entry.dedupKey);
    return false;
  });
  const moved = files.filter((entry) => !copies.includes(entry));
  const landed = moved.flatMap((entry) =>
    entry.status === "ready" && entry.uploaded !== null ? [entry.uploaded] : [],
  );
  const attachments = [...$.model.attachments, ...landed];
  const imageKeys = { ...$.model.imageKeys };
  const imageBytes = { ...$.model.imageBytes };
  for (const entry of moved) {
    if (entry.uploaded !== null && entry.dedupKey !== undefined) {
      imageKeys[entry.uploaded.id] = entry.dedupKey;
    }
    if (entry.uploaded !== null && entry.dataUrl !== undefined) {
      imageBytes[entry.uploaded.id] = entry.dataUrl;
    }
  }
  const previews = { ...$.model.previews };
  for (const entry of moved) {
    if (entry.uploaded !== null && entry.previewUrl !== null) {
      previews[entry.uploaded.id] = entry.previewUrl;
    }
  }
  const pending = [
    ...$.model.pending,
    ...moved.filter((entry) => entry.status !== "ready").map(draftPendingOf),
  ];
  const step = writeDraft($, text, null, {
    stored: {
      attachments,
      previews,
      imageBytes,
      files: draftFiles({ reattach: $.model.reattach, pending }, text),
    },
  })
    .evolve({
      attachments,
      previews,
      imageKeys,
      imageBytes,
      pending,
      uploading: $.model.uploading + moved.filter((entry) => entry.status === "uploading").length,
      // apps/web: an image still preparing would join a send held for the draft's own uploads.
      ...(moved.some((entry) => entry.status !== "ready") && { sendAfterUpload: false }),
      questionAttachments: (list) => list.filter((entry) => !files.includes(entry)),
    })
    .run(
      ...revokeQuestionPreviews(copies),
      ...copies.map((entry) =>
        ReleaseUpload.make({
          id: entry.id,
          environmentId: $.props.environmentId,
          uploaded: false,
        }),
      ),
    );
  const dropped = files.slice(room).map((entry) => entry.file.name);
  return {
    step:
      dropped.length === 0
        ? step
        : step.send(Toast.Owner, notRestoredToast(messagesFor($.reads.i18n.locale), dropped)),
    moved,
  };
};

/**
 * apps/web's returnUnsentAnswersToThreadDraft: questions that closed unsent give their typed
 * answers to the thread's draft, each its own paragraph, with every file given to them that fits.
 */
const takeReturnedQuestions = ($: ComposerStep, returned: ReadonlyArray<ReturnedQuestion>) => {
  const requestIds = new Set<string>(returned.map((entry) => entry.requestId));
  const files = $.model.questionAttachments.filter((entry) => requestIds.has(entry.requestId));
  const answers = returned.flatMap((entry) => entry.answers);
  // A composer that loaded after they were saved has them already.
  const saved = answers.length > 0 && $.model.draft.trimEnd().endsWith(answers.join("\n\n"));
  const text =
    answers.length === 0 || saved ? $.model.draft : appendUnsentAnswers($.model.draft, answers);
  if (files.length === 0 && text === $.model.draft) return $;
  return questionFilesIntoDraft($, files, text).step;
};

/**
 * apps/web: picking an option replaces typed text, which goes back to the thread's draft with the
 * files given to it; left on the question, they would be sent with the option. One the draft has
 * no room for is released.
 */
const pickQuestionOption = (
  $: ComposerStep,
  m: Messages,
  progress: QuestionProgress,
  value: string,
) => {
  const picked = { questionDraft: pickOption(progress, value) };
  const displaced = progress.customAnswer;
  const textDisplaced = displaced.trim().length > 0;
  // apps/web: the answer can be attachments alone, so they leave the question with or without text.
  const files = $.model.questionAttachments.filter(
    (entry) =>
      entry.requestId === progress.pending.requestId && entry.questionId === progress.question.id,
  );
  const setAside = () => {
    const text = textDisplaced ? carryDisplacedAnswer($.model.draft, displaced) : $.model.draft;
    const { step: movedStep, moved } = questionFilesIntoDraft($, files, text);
    const step = movedStep.evolve({
      ...picked,
      questionImports: endQuestionImports(questionTargetOf(progress)),
      ...(textDisplaced && {
        setAsideAnswers: [
          ...$.model.setAsideAnswers,
          {
            requestId: progress.pending.requestId,
            questionId: progress.question.id,
            text: displaced,
            attachments: moved,
          },
        ],
      }),
    });
    if (!textDisplaced) return step;
    const toast: Toast.ToastInput = {
      id: "composer-question-set-aside",
      variant: "info",
      title: m(msg("Your typed text was set aside")),
      description: m(msg("It will be back in the composer once the question is answered.")),
    };
    // apps/web tags this toast with the thread, so it shows only while the thread is open.
    const scope = threadScopeOf($.props);
    return scope === null
      ? step.send(Toast.Owner, Toast.add(toast))
      : step.send(Toast.ScopedOwner, Toast.addScoped(scope, toast));
  };
  // apps/web: without room for all of them the option is not taken; they would be sent with it.
  const room =
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS - $.model.attachments.length - $.model.pending.length;
  if (files.length > room) {
    const toast: Toast.ToastInput = {
      id: "composer-question-set-aside-limit",
      variant: "error",
      title: m(msg("The attachment limit has been reached.")),
    };
    const scope = threadScopeOf($.props);
    return scope === null
      ? $.send(Toast.Owner, Toast.add(toast))
      : $.send(Toast.ScopedOwner, Toast.addScoped(scope, toast));
  }
  const step =
    !textDisplaced && files.length === 0
      ? $.evolve({ ...picked, questionImports: endQuestionImports(questionTargetOf(progress)) })
      : setAside();
  return progress.question.multiSelect
    ? step
    : step.run(
        WaitBeforeAdvance.make({
          requestId: progress.pending.requestId,
          questionId: progress.question.id,
        }),
      );
};

const sendOrWarn = ($: ComposerStep, alternate: boolean, m: Messages, variant?: SendVariant) => {
  // apps/web's submitAfterDictation: a send during the prompt's dictation goes out with its
  // transcript, keeping the first Send, Steer or Queue choice. One still starting is dropped.
  if (dictating($.model) && $.model.voiceTarget === "prompt" && $.model.voiceQuestion === null) {
    if ($.model.voiceSend !== null || $.model.voice === "starting") return $.model;
    // apps/web's composerMenusClosed: the wait shuts the controls' menus; the stash stays.
    const held = {
      voiceSend: { alternate, ...(variant === undefined ? {} : { variant }) },
      panel: $.model.panel === "stash" ? ("stash" as const) : ("none" as const),
    };
    return $.model.voice === "recording" ? finishVoice($).evolve(held) : $.evolve(held);
  }
  if ($.model.skillTextRead !== null) return skillTextPendingNotice($);
  if ($.model.previewFilesPending) return previewFilesPendingNotice($, "send");
  const question = openQuestion($.model, $.props);
  if (question !== null) return sideChatFromAnswer($, question, m) ?? advanceQuestion($, question);
  // apps/web: with nothing to send, Enter (and the button) resume a thread that can go on.
  if (
    $.props.canResume === true &&
    $.model.replacing === null &&
    $.model.draft.trim().length === 0 &&
    $.model.attachments.length === 0 &&
    $.model.uploading === 0
  ) {
    return $.props.isSending || viewOf($).notices.connection !== null
      ? $.model
      : $.emit(ComposerEvents.RequestedResume());
  }
  const reason = blockedSideChat($);
  return reason === null
    ? submit($, alternate, variant)
    : $.send(
        Toast.Owner,
        Toast.add({
          id: "composer-side-chat",
          variant: "warning",
          title: m(msg("Side chat not started")),
          description: reason,
        }),
      );
};

/**
 * Back to the draft a replacement set aside. What was attached during the edit went with the save,
 * or with a cancel is dropped, as apps/web's separate edit draft.
 */
const endReplacement = (
  $: ComposerStep,
  replacing: NonNullable<ComposerModel["replacing"]>,
  saved: boolean,
) => {
  const text = replacing.previousDraft;
  const revoke = saved
    ? []
    : Object.values($.model.previews)
        .filter((url) => url.startsWith("blob:"))
        .map((url) => RevokePreview.make({ url }));
  return writeDraft($, text, text.length)
    .evolve({
      replacing: null,
      attachments: replacing.previousAttachments,
      previews: replacing.previousPreviews,
      pending: [],
      uploading: 0,
      sendAfterUpload: false,
      uploadError: null,
      threadMentions: replacing.previousContext?.threadMentions ?? [],
      annotations: replacing.previousContext?.annotations ?? [],
      replyTo: replacing.previousContext?.replyTo ?? null,
      previewing: null,
    })
    .run(...revoke);
};

/** apps/web's queued edit save: text, the kept and new attachments, and the context, together. */
const submitReplacement = ($: ComposerStep, replacing: NonNullable<ComposerModel["replacing"]>) => {
  // The alert resolves these when it draws.
  const edited = trimMessageText($.model.draft);
  const existing = replacing.existing;
  if ($.model.uploading > 0) return $.model;
  if ($.model.pending.some((entry) => entry.status === "failed")) {
    return $.evolve({ uploadError: msg("Retry or remove failed uploads before saving.") });
  }
  const added = existing === null ? [] : $.model.attachments;
  if ((existing?.length ?? 0) + added.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return $.evolve({
      uploadError: asText(
        msg`A message can have at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
      ),
    });
  }
  if (edited.length === 0 && (existing?.length ?? 0) === 0 && added.length === 0) return $.model;
  return endReplacement($, replacing, true).emit(
    ComposerEvents.SubmittedReplacement({
      id: replacing.id,
      text: withReplyReference(edited, $.model.replyTo),
      existing: existing === null ? null : [...existing],
      attachments: [...added],
      threadMentions: [...$.model.threadMentions],
      annotations: [...$.model.annotations],
      ...($.model.replyTo === null ? {} : { replyTo: $.model.replyTo }),
    }),
  );
};

/** The lightbox on the draft's image `id`, with its other images, as apps/web's tiles open it. */
const openImage = ($: ComposerStep, id: string) => {
  const existing = $.model.replacing?.existing ?? [];
  const previews = { ...$.model.replacing?.existingPreviews, ...$.model.previews };
  const drafted = new Set($.model.attachments.map((attachment) => attachment.id));
  const images = [...existing, ...$.model.attachments].flatMap((attachment) => {
    const src = $.model.fullImages[attachment.id] ?? previews[attachment.id];
    return attachment.type === "image" &&
      src !== undefined &&
      $.model.screenshots[attachment.id] === undefined
      ? [
          {
            id: attachment.id,
            item: {
              src,
              name: attachment.name,
              kind: "image" as const,
              remote: false,
              // apps/web's "Draw on image": a drawing saved over a draft image replaces it.
              ...(drafted.has(attachment.id)
                ? { edit: { key: attachment.id, mimeType: attachment.mimeType } }
                : {}),
            },
          },
        ]
      : [];
  });
  const index = images.findIndex((image) => image.id === id);
  if (index < 0) return $.model;
  // apps/web opens the full image; a reloaded draft kept only its thumbnail, so the uploaded
  // attachment is shown instead.
  const uploaded = images.flatMap((image, position) =>
    $.model.fullImages[image.id] === undefined ? [{ index: position, attachmentId: image.id }] : [],
  );
  const gallery = { items: images.map((image) => image.item), index };
  return uploaded.length === 0
    ? $.run(ShowComposerLightbox.make(gallery))
    : $.run(ShowUploadedDraftImages.make({ ...gallery, uploaded }));
};

/**
 * apps/web's file chip and tile press: a video plays in the lightbox, any other file opens the
 * preview dialog, read from the staged file while it has not uploaded.
 */
const openAttachment = ($: ComposerStep, id: string) => {
  const pending = $.model.pending.find((entry) => entry.id === id);
  if (pending !== undefined) {
    const video = videoMimeType({ name: pending.file.name, mimeType: pending.file.type }) !== null;
    if (pending.previewUrl === null) {
      return $.run(MakeLocalPreview.make({ id, file: pending.file, open: true }));
    }
    // apps/web's preparing image tile opens its local copy in the lightbox.
    const kind = video ? "video" : pending.type === "image" ? "image" : null;
    return kind !== null
      ? $.run(
          ShowComposerLightbox.make({
            items: [{ src: pending.previewUrl, name: pending.file.name, kind, remote: false }],
            index: 0,
          }),
        )
      : $.evolve({ previewing: id });
  }
  const attachment = [...$.model.attachments, ...($.model.replacing?.existing ?? [])].find(
    (candidate) => candidate.id === id,
  );
  if (attachment === undefined) return $.model;
  if (videoMimeType(attachment) === null) return $.evolve({ previewing: id });
  const local = $.model.previews[id];
  return local !== undefined
    ? $.run(
        ShowComposerLightbox.make({
          items: [{ src: local, name: attachment.name, kind: "video", remote: false }],
          index: 0,
        }),
      )
    : $.run(
        PlayUploadedVideo.make({
          attachmentId: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
        }),
      );
};

const retryUpload = ($: ComposerStep, entry: PendingAttachment) =>
  uploadFile($, entry.file, { pendingId: entry.id, retry: true });

const retryPending = ($: ComposerStep, id: string) => {
  const entry = $.model.pending.find((candidate) => candidate.id === id);
  if (entry === undefined || entry.status !== "failed" || $.model.limitHeld.includes(id)) {
    return $.model;
  }
  return $.evolve({
    uploading: (n) => n + 1,
    pending: (list) =>
      list.map((candidate) =>
        candidate.id === id ? { ...candidate, status: "uploading", error: null } : candidate,
      ),
  }).run(retryUpload($, entry));
};

/**
 * apps/web's codexFeedbackOffered: on a Codex model, alone and with nothing but the prompt in the
 * draft, `/feedback [reason]` reports the session to OpenAI instead of sending. A reply stays.
 */
const codexFeedbackCommand = ($: ComposerStep, text: string) =>
  findCatalogProvider(viewOf($).catalog, $.props.provider)?.driver === "codex" &&
  ($.props.selectedModels?.length ?? 0) <= 1 &&
  $.model.pending.length === 0 &&
  $.model.annotations.length === 0 &&
  $.model.threadMentions.length === 0 &&
  $.reads.reviewComments.length === 0
    ? parseCodexFeedbackCommand(text)
    : null;

const codexThreadNeeded = (m: Messages) =>
  Toast.add({
    id: "composer-codex-feedback",
    variant: "warning",
    title: m(msg("Start a Codex thread first")),
    description: m(msg("Send a message before you submit feedback.")),
  });

/**
 * apps/web's restoreComposerDraft: a failed send comes back after anything typed since, its
 * attachments merged with the draft's.
 */
const restoreFailedSend = (
  $: ComposerStep,
  failure: {
    readonly message: string;
    readonly text: string;
    readonly attachments: ReadonlyArray<UploadedAttachment>;
    readonly previews: Readonly<Record<string, string>>;
  },
) => {
  const current = $.model.draft;
  const joined = current.trim().length > 0 ? `${current}\n\n${failure.text}` : failure.text;
  const { returned, dropped, text: next } = fitReturnedAttachments($, failure.attachments, joined);
  const merged = [...$.model.attachments, ...returned];
  const previews = { ...failure.previews, ...$.model.previews };
  const step = writeDraft($, next, next.length, {
    stored: { attachments: merged, previews },
  }).evolve({ attachments: merged, previews, uploadError: failure.message });
  return dropped.length === 0
    ? step
    : step.send(Toast.Owner, notRestoredToast(messagesFor($.reads.i18n.locale), dropped));
};

/**
 * apps/web's restoreDraftAttachments: attachments coming back join the draft as far as its
 * per-message limit allows; the rest lose their chips in `text`.
 */
const fitReturnedAttachments = (
  $: ComposerStep,
  attachments: ReadonlyArray<UploadedAttachment>,
  text: string,
) => {
  const held = new Set($.model.attachments.map((attachment) => attachment.id));
  const fresh = attachments.filter((attachment) => !held.has(attachment.id));
  const room = Math.max(0, composerRoom($.model));
  const dropped = fresh.slice(room);
  return {
    returned: fresh.slice(0, room),
    dropped: dropped.map((attachment) => attachment.name),
    text:
      dropped.length === 0
        ? text
        : removeInlineContextReference(text, new Set(dropped.map(attachmentContextId))).prompt,
  };
};

const composerRoom = (model: Pick<ComposerModel, "attachments" | "pending">) =>
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS - model.attachments.length - model.pending.length;

/** apps/web's restoreDraftAttachments toast: names what came back to a full draft and was let go. */
const notRestoredToast = (m: Messages, names: ReadonlyArray<string>) =>
  Toast.add({
    id: "composer-attachments-not-restored",
    variant: "warning",
    title: m(msg("Some attachments were not restored")),
    description: m(
      msg`${{ names: names.join(", ") }} could not be restored: the composer is at its ${{ limit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}-attachment limit.`,
    ),
  });

/**
 * Held sends that failed, maybe while this draft was away: they come back as one failed send,
 * and the files they waited for return as tiles from the page's queue.
 */
/** apps/web's queued file drop: the composer takes the files in as a drop on itself. */
const takePendingFileDrops = ($: ComposerStep, files: ReadonlyArray<File>) =>
  $.run(
    ResolveComposerDrop.make({
      files: [...files],
      environmentId: $.props.environmentId,
      locale: $.reads.i18n.locale ?? "en",
    }).pipe(Command.map((drop) => ComposerMessage.ResolvedDrop(drop))),
  );

const takeBackHeldSends = ($: ComposerStep, failures: ReadonlyArray<HeldSendFailure>) => {
  const last = failures.at(-1);
  if (last === undefined) return $.model;
  return restoreFailedSend($, {
    message: last.message,
    text: failures.map((failure) => failure.text).join("\n\n"),
    attachments: failures.flatMap((failure) => failure.attachments),
    previews: Object.assign({}, ...failures.map((failure) => failure.previews)),
  }).run(
    HeldSendFailures.set(uploadOwner($.props), []),
    RestoreHeldUploads.make({ uploads: failures.flatMap((failure) => failure.waiting) }),
  );
};

/**
 * apps/web's attachment target key: the open question's draft while one takes the composer's
 * files, else the composer's own. A previewed file lands only in the draft it was added for.
 */
const previewFileTarget = (
  model: Pick<ComposerModel, "questionDraft" | "shownQuestion">,
  props: ComposerProps,
) => {
  const progress = openQuestion(model, props);
  return progress === null
    ? "draft"
    : `question:${progress.pending.requestId}:${progress.question.id}`;
};

/** The composer as a taker of previewed files, and its draft's claim while one is read. */
const previewFileSubscriptions = (
  { threadId, offered, operate, ready }: NonNullable<ComposerProps["previewFiles"]>,
  target: string,
) => [
  Subscription.make("preview-files", `${threadId}:${target}:${offered}:${operate}:${ready}`, () =>
    Stream.unwrap(
      Effect.map(PreviewComposerInbox, (inbox) =>
        inbox
          .receivePreviewFiles(threadId, { target, offered, operate, ready })
          .pipe(Stream.map(previewFileMessage)),
      ),
    ),
  ),
  Subscription.make("preview-files-pending", `${threadId}:${target}`, () =>
    Stream.unwrap(
      Effect.map(PreviewComposerInbox, (inbox) =>
        inbox
          .previewFilesPending(threadId, target)
          .pipe(Stream.map((pending) => ComposerMessage.ChangedPreviewFilesPending({ pending }))),
      ),
    ),
  ),
];

const previewFileMessage = (delivery: PreviewFileDelivery) => {
  switch (delivery._tag) {
    case "Read":
      return ComposerMessage.ReceivedPreviewFile({ file: delivery.file });
    case "Failed":
      return ComposerMessage.FailedPreviewFile({ error: delivery.error });
    case "NotReady":
      return ComposerMessage.RefusedPreviewFile();
  }
};

/** apps/web's pendingDraftWork notice: a previewed file still on its way holds the draft. */
const previewFilesPendingNotice = ($: ComposerStep, retry: "send" | "stash") => {
  const m = messagesFor($.reads.i18n.locale);
  return $.send(
    Toast.Owner,
    Toast.add({
      id: "composer-preview-files-pending",
      variant: "info",
      title: m(msg("Still bringing attached context into this message.")),
      description:
        retry === "send"
          ? m(msg("Send again once its chip resolves."))
          : m(msg("Stash again once its chip resolves.")),
    }),
  );
};

/** apps/web's pendingDraftWork notice while a `:skill` pick's instructions are on their way. */
const skillTextPendingNotice = ($: ComposerStep) => {
  const m = messagesFor($.reads.i18n.locale);
  return $.send(
    Toast.Owner,
    Toast.add({
      id: "composer-skill-text-pending",
      variant: "info",
      title: m(msg("Still inserting skill instructions into this message.")),
      description: m(msg("Send again once they appear in the draft.")),
    }),
  );
};

/** apps/web's busy-send notice: a send while the previous one is still on its way. */
const stillSending = (m: Messages) =>
  Toast.add({
    id: "composer-still-sending",
    variant: "info",
    title: m(msg("Still sending your previous message.")),
    description: m(msg("Send again once it goes through or fails.")),
  });

const submit = ($: ComposerStep, alternate: boolean, variant?: SendVariant) => {
  const replacing = $.model.replacing;
  if (replacing !== null) return submitReplacement($, replacing);
  const text = trimMessageText($.model.draft);
  const linked = new Set<string>(
    collectComposerContextReferences(text).map((ref) => ref.contextId),
  );
  // An annotation's screenshot goes only with its annotation.
  const attachments = $.model.attachments.filter((attachment) => {
    const annotation = $.model.screenshots[attachment.id];
    return annotation === undefined || linked.has(annotation);
  });
  if (text.length === 0 && attachments.length === 0 && $.model.pending.length === 0) {
    return $.model;
  }
  if (
    $.props.fork !== undefined &&
    canSendDirectly($.props) &&
    holdsOnlyText($.model) &&
    isForkComposerCommand(text)
  ) {
    return requestFork($, $.model.draft, 0, $.model.draft.length);
  }
  if ($.props.isSending) return $.send(Toast.Owner, stillSending(messagesFor($.reads.i18n.locale)));
  // apps/web holds every send while a `/feedback` upload is on its way.
  if ($.reads.feedback.some((submission) => submission.status === "uploading")) return $.model;
  const feedback = attachments.length === 0 ? codexFeedbackCommand($, text) : null;
  if (feedback !== null) {
    return $.props.threadId === undefined
      ? $.send(Toast.Owner, codexThreadNeeded(messagesFor($.reads.i18n.locale)))
      : $.run(
          CheckCodexFeedback.make({
            threadId: $.props.threadId,
            command: text,
            ...(feedback.reason === undefined ? {} : { reason: feedback.reason }),
          }),
        );
  }
  if (
    sendBlockReason(
      $.model,
      $.props,
      lostFiles($.model).length,
      pendingKeysBlockReason($.reads.pendingKeys, $.model.draft),
    ) !== null
  ) {
    return $.model;
  }
  // apps/web: sending retries failed uploads first, once, and never sends without them.
  const failed = $.model.pending.filter(
    (entry) => entry.status === "failed" && !$.model.limitHeld.includes(entry.id),
  );
  // apps/web's held send: the draft clears now and the message goes once its files land, even
  // after the composer leaves. A send the page can't carry that way waits here instead.
  const held =
    $.model.uploading > 0 &&
    failed.length === 0 &&
    canSendDirectly($.props) &&
    parseSideChatCommand(text) === null &&
    $.model.snapShotLandings.length === 0 &&
    $.model.pending.every((entry) => entry.annotation === null);
  if ($.model.uploading > 0 && !held) return $.evolve({ sendAfterUpload: true });
  if (failed.length > 0 && $.model.sendAfterUpload) {
    return $.evolve({
      sendAfterUpload: false,
      uploadError: messagesFor($.reads.i18n.locale)(
        msg("Retry or remove failed uploads before sending."),
      ),
    });
  }
  if (failed.length > 0) {
    return $.evolve({
      sendAfterUpload: true,
      uploading: (n) => n + failed.length,
      uploadError: null,
      pending: (list) =>
        list.map((entry) =>
          entry.status === "failed" ? { ...entry, status: "uploading", error: null } : entry,
        ),
    }).run(...failed.map((entry) => retryUpload($, entry)));
  }
  const annotations = $.model.annotations.map((record) => {
    if (record.kind !== "preview-annotation") return record;
    const screenshot = attachments.find(
      (attachment) => $.model.screenshots[attachment.id] === record.contextId,
    );
    return screenshot === undefined
      ? record
      : { ...record, screenshotContextId: attachmentContextId(screenshot) };
  });
  const previews = $.model.previews;
  const textOnly = attachments.length === 0;
  if (textOnly && /^\/clear\s*$/i.test(text) && viewOf($).catalog?.freshContextSupported) {
    return writeDraft($, "", 0)
      .evolve({ freshSession: true })
      .emit(ComposerEvents.ChangedFreshSession({ armed: true }));
  }
  if (isUsageLimitsCommand(text) && usageLimitsOffered($)) {
    return usageLimitsAvailable($)
      ? writeDraft($, "", 0).run(ReadUsageLimitsClock.make())
      : $.evolve({ usageLimits: null }).send(
          Toast.Owner,
          usageLimitsUnavailable(messagesFor($.reads.i18n.locale)),
        );
  }
  const catalogModel = findCatalogModel(viewOf($).catalog, $.props.provider, $.props.model);
  const modelOptions = explicitSelections(catalogModel, optionsFor($.model, $.props));
  // apps/web's rememberedModelOptions: each other model starts on the traits last picked for it.
  const selectedModelOptions = Object.fromEntries(
    ($.props.selectedModels ?? []).flatMap((key) => {
      const split = key.indexOf("::");
      if (split < 0 || key === modelKey($.props.provider, $.props.model)) return [];
      const options = explicitSelections(
        findCatalogModel(
          viewOf($).catalog,
          ProviderInstanceId.make(key.slice(0, split)),
          key.slice(split + 2),
        ),
        $.model.optionsByModel[key] ?? $.model.stickyOptions[key] ?? [],
      );
      return options.length > 0 ? [[key, [...options]] as const] : [];
    }),
  );
  const dispatchMode = $.props.isRunning
    ? dispatchModeFor({
        running: true,
        alternate,
        followUpBehavior: viewOf($).settings.followUpBehavior,
      })
    : "auto";
  const waitFor = held
    ? $.model.pending.map((entry) => ({ id: entry.id, type: entry.type, replaces: entry.replaces }))
    : [];
  const clearedDraft = writeDraft($, "", 0, { stored: { attachments: [], previews: {} } })
    .evolve({
      attachments: [],
      previews: {},
      fullImages: {},
      imageBytes: {},
      parkedUploads: {},
      ...(held ? { pending: [], uploading: 0 } : {}),
      screenshots: {},
      imageKeys: {},
      sendAfterUpload: false,
      uploadError: null,
      panel: "none",
      freshSession: false,
      keepFullHistory: false,
      threadMentions: [],
      annotations: [],
      citationComment: null,
      replyTo: null,
      usageLimits: null,
      ...typingStopped($.model),
    })
    .run(...Object.values($.model.fullImages).map((url) => RevokePreview.make({ url })));
  const cleared = $.model.freshSession
    ? clearedDraft.emit(ComposerEvents.ChangedFreshSession({ armed: false }))
    : clearedDraft;
  const key = storageKeyOf($.props);
  const clearStored =
    key === null ? [] : [PersistDraft.make({ key, draft: storedDraft("", [], {}, {}) })];
  const threadMentions = [...$.model.threadMentions];
  if (canSendDirectly($.props)) {
    const side = parseSideChatCommand(text);
    const input = {
      threadId: $.props.threadId,
      text: side?.prompt ?? withReplyReference(text, $.model.replyTo),
      provider: $.props.provider,
      model: $.props.model,
      modelOptions: [...modelOptions],
      attachments: [...attachments],
      // A fresh session starts a new provider conversation, so it queues instead of steering.
      dispatchMode: side
        ? ("auto" as const)
        : $.model.freshSession && dispatchMode === "steer"
          ? ("queue" as const)
          : dispatchMode,
      freshContext: side ? false : $.model.freshSession,
      threadMentions,
      annotations: [...annotations, ...$.reads.reviewComments.map(reviewCommentContextRecord)],
      ...($.model.replyTo === null || side ? {} : { replyTo: $.model.replyTo }),
      compactFirst:
        side === null &&
        !$.model.freshSession &&
        $.props.compactBeforeSendTokens !== undefined &&
        !$.model.keepFullHistory,
    };
    const sent = cleared.run(
      ...clearStored,
      side
        ? StartSideChat.make({
            input,
            runtimeMode: effectiveRuntimeMode($.model, $.props),
            previews,
            locale: $.reads.i18n.locale,
          })
        : SendPrompt.make({
            input: { ...input, ...nextTurnOf($.model, $.props) },
            previews,
            ...reloadSkillsOf(input.text, $.props),
            ...(input.dispatchMode === "queue" || waitFor.length > 0
              ? { queuedKey: threadKeyOf($.props) }
              : { directKey: threadKeyOf($.props) }),
            ...(waitFor.length > 0
              ? {
                  waitFor,
                  owner: uploadOwner($.props),
                  ...(key === null
                    ? {}
                    : {
                        keepSaved: {
                          key,
                          draft: storedDraft(
                            $.model.draft,
                            $.model.attachments,
                            $.model.previews,
                            $.model.imageBytes,
                            draftFiles($.model, $.model.draft),
                          ),
                        },
                      }),
                  // apps/web: a sent video keeps its thumbnail while it uploads.
                  heldPreviews: [
                    ...attachments.flatMap((attachment) => {
                      const src = previews[attachment.id];
                      if (src === undefined) return [];
                      const video =
                        videoMimeType({ name: attachment.name, mimeType: attachment.mimeType }) !==
                        null;
                      return attachment.type === "image" || video ? [{ src, video }] : [];
                    }),
                    ...$.model.pending.flatMap((entry) => {
                      if (entry.previewUrl === null) return [];
                      const video =
                        videoMimeType({ name: entry.file.name, mimeType: entry.file.type }) !==
                        null;
                      return entry.type === "image" || video
                        ? [{ src: entry.previewUrl, video }]
                        : [];
                    }),
                  ],
                }
              : {}),
          }),
    );
    return variant === "newThread" && side === null
      ? sent.run(
          Router.push(
            AppRoute,
            AppRoute.NewThread({
              search: {
                env: $.props.environmentId,
                ...($.props.projectId === undefined ? {} : { project: $.props.projectId }),
              },
            }),
          ).pipe(Command.asNoop),
        )
      : side === null
        ? // Its thread holds the sent message in view as the turn starts, as for SubmittedPrompt.
          sent.emit(
            ComposerEvents.SentPrompt(),
            ...(variant === "next" ? [ComposerEvents.RequestedNextThread()] : []),
          )
        : sent;
  }
  return cleared.run(...clearStored).emit(
    ComposerEvents.SubmittedPrompt({
      text,
      ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
      ...(modelOptions.length > 0 ? { modelOptions: [...modelOptions] } : {}),
      ...(Object.keys(selectedModelOptions).length > 0 ? { selectedModelOptions } : {}),
      ...($.props.isRunning ? { dispatchMode } : {}),
      ...($.model.freshSession ? { freshContext: true } : {}),
      ...(threadMentions.length > 0 ? { threadMentions } : {}),
      ...(variant === "background" ? { background: true } : {}),
    }),
  );
};

// apps/web's ComposerSurface: theme-aware glass and outline tokens, then the card that paints them.
const SURFACE_VARS = [
  "[--chat-composer-drawer-inset:1.375rem] [--chat-composer-glass-surface:var(--card)] [--chat-composer-outline:rgb(0_0_0/8%)] [--chat-composer-contrast-outline:color-mix(in_srgb,var(--chat-composer-outline),var(--foreground)_var(--appearance-contrast-border-boost))]",
  "dark:[--chat-composer-glass-surface:var(--surface-raised)] dark:[--chat-composer-highlight:rgb(255_255_255/3%)] dark:[--chat-composer-outline:color-mix(in_srgb,var(--color-white)_5%,transparent)]",
  "[html[data-theme-id]_&]:[--chat-composer-glass-surface:var(--app-theme-surface-raised)] [html[data-theme-id]_&]:[--chat-composer-outline:var(--app-theme-toolbar-border)]",
  "dark:[html[data-theme-id]:not([data-theme-id=t3-chat])_&]:[--chat-composer-highlight:color-mix(in_srgb,var(--app-theme-input)_12%,transparent)] dark:[html[data-theme-id]:not([data-theme-id=t3-chat])_&]:[--chat-composer-outline:color-mix(in_srgb,var(--app-theme-input)_30%,var(--background))]",
  "dark:[html[data-theme-id=t3-chat]_&]:[--chat-composer-highlight:color-mix(in_srgb,#432d48_12%,transparent)] dark:[html[data-theme-id=t3-chat]_&]:[--chat-composer-outline:#241e28]",
].join(" ");

const SURFACE =
  "relative z-10 rounded-2xl p-px bg-(--chat-composer-glass-surface)/(--glass-opacity) shadow-composer glass-backdrop after:pointer-events-none after:absolute after:inset-0 after:z-1 after:rounded-[inherit] after:border dark:shadow-none dark:after:inset-shadow-2xs dark:after:inset-shadow-(color:--chat-composer-highlight)";

const SendArrow = <M>(h: Html.H<M>) =>
  h
    .el("svg")
    .attrs({ width: "14", height: "14", viewBox: "0 0 14 14", fill: "none", "aria-hidden": "true" })
    .children(
      h.el("path").attrs({
        d: "M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5",
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );

// The default keybindings and platform are fixed for the page's life; resolve them once.
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD_LABEL = IS_MAC ? "⌘" : "Ctrl";
/** The key whose hold flips a send while a turn runs to the alternate action. */
const ALTERNATE_MODIFIER_KEY = IS_MAC ? "Meta" : "Control";
const alternateModifierOf = (press: Pick<Html.KeyPayload, "meta" | "ctrl">) =>
  IS_MAC ? press.meta : press.ctrl;

/** Where and with what a click was made. Null for the keyboard, which cannot repeat a click. */
const pointerPress = (click: Html.ClickPayload) =>
  click.clickCount === 0 ? null : { x: click.x, y: click.y, source: click.pointerType };

/** apps/web's STOP_PENDING_MAX_MS: a stop that has not landed by then can be pressed again. */
const STOP_PENDING_MAX = "10 seconds";
/** apps/web's STOP_LANDED_CLICK_GUARD_MS, so repeated Stop clicks cannot send. */
const STOP_LANDED_CLICK_GUARD = "500 millis";
const DICTATION_SHORTCUT = shortcutLabelForCommand("composer.dictation", {
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
});

/** apps/web's DISCONNECT_DELAY_MS: a brief outage does not offer to switch the server off. */
const DISCONNECT_DELAY = "20 seconds";

/** apps/web's ENVIRONMENT_RECONNECT_WARNING_GRACE_MS: brief reconnects stay quiet. */
const RECONNECT_WARNING_GRACE = "2 seconds";

const COMPACT_TOGGLE =
  "flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2 font-medium text-base text-foreground/80 tabular-nums outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 sm:text-sm aria-pressed:bg-accent/60 aria-pressed:text-foreground [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:text-muted-foreground";

/** The picker's rows: the thread's options, plus its selected model when the provider dropped it. */
const pickerModelOptions = (model: Pick<ComposerView, "catalog">, props: ComposerProps) =>
  withPickerReadyProviders(
    withUnavailableSelection(
      withProviderLock(props.modelOptions, model.catalog, props.lockedProviderInstance),
      model.catalog,
      props.provider,
      props.model,
    ),
    model.catalog,
  );

/** The current model's row; apps/web's first arrow press lands there. */
const currentModelIndex = ($: ComposerStep) => {
  const current = modelKey($.props.provider, $.props.model);
  const { rows } = visibleModelRows(pickerModelOptions(viewOf($), $.props).options, {
    query: "",
    provider: pickerTabOf(viewOf($), $.props),
    favorites: viewOf($).favorites,
    expandedLegacy: $.model.expandedLegacy,
    current,
    providers: viewOf($).catalog?.providers ?? [],
    expandedSubProviders: $.model.expandedSubProviders,
  });
  return rows.findIndex((row) => modelKey(row.provider, row.model) === current);
};

/** apps/web opens the picker on the current model's backend, so its models show without a click. */
const openedSubProviders = ($: ComposerStep) => {
  const subProvider = findCatalogModel(
    viewOf($).catalog,
    $.props.provider,
    $.props.model,
  )?.subProvider;
  return subProvider === undefined ? [] : [subProviderSectionKey($.props.provider, subProvider)];
};

const toggleModelPicker = ($: ComposerStep) =>
  frozenForVoiceSend($.model)
    ? $
    : $.evolve({
        panel: $.model.panel === "model" ? "none" : "model",
        modelQuery: "",
        // apps/web highlights no row until the pointer or an arrow key moves to one.
        modelIndex: -1,
        pickerProvider: null,
        pickerPermissionsOpen: false,
        expandedSubProviders: openedSubProviders($),
        modelOpenedOnPress: false,
      });

const pickModel = ($: ComposerStep, provider: ProviderInstanceId, model: string) => {
  // apps/web's rememberedOptions: a picked model starts with the traits last chosen for it.
  const key = modelKey(provider, model);
  const remembered = $.model.stickyOptions[key];
  const picked = $.model.optionsByModel[key] ?? remembered ?? [];
  // apps/web's normalizeSelectionOptions: the model's own options, and an ACP agent keeps the
  // provider chosen for the shown model.
  const catalogProvider = findCatalogProvider(viewOf($).catalog, provider);
  const descriptors = catalogProvider?.models.find((entry) => entry.slug === model)?.descriptors;
  const options =
    normalizeSelectionOptions(
      { instanceId: provider, model, ...(picked.length > 0 ? { options: [...picked] } : {}) },
      catalogProvider?.driver,
      descriptors === undefined ? undefined : { optionDescriptors: descriptors },
      {
        instanceId: $.props.provider,
        model: $.props.model,
        options: [...optionsFor($.model, $.props)],
      },
    ).options ?? [];
  // apps/web focuses the composer after a pick, which opens a resting one.
  const step = $.evolve({
    ...(remembered === undefined || $.model.optionsByModel[key] !== undefined
      ? {}
      : { optionsByModel: { ...$.model.optionsByModel, [key]: remembered } }),
    panel: "none",
    modelQuery: "",
    modelIndex: -1,
    composerFocused: true,
  }).run(focusPrompt());
  return provider === $.props.provider && model === $.props.model
    ? step
    : step.run(StickyModel.save({ provider, model })).emit(
        ComposerEvents.SelectedModel({
          provider,
          model,
          ...(options.length > 0 ? { options: [...options] } : {}),
        }),
      );
};

const selectModelOption = ($: ComposerStep, id: string, value: string | boolean) => {
  const key = modelKey($.props.provider, $.props.model);
  const next = withSelection(
    findCatalogModel(viewOf($).catalog, $.props.provider, $.props.model),
    optionsFor($.model, $.props),
    id,
    value,
  );
  // apps/web's persistSticky: the model's traits are remembered for its next pick.
  const sticky = withStickyOptions($.model.stickyOptions, key, next);
  const step = $.evolve({
    optionsByModel: (map) => ({ ...map, [key]: next }),
    stickyOptions: sticky,
  }).run(StickyModelOptions.save(sticky));
  // apps/web keeps a draft's picked traits with its model pick, so a reload starts with them.
  const draftKey = $.props.threadId === undefined ? null : storageKeyOf($.props);
  return draftKey === null
    ? step
    : step.run(
        SaveDraftPickOptions.make({
          key: draftKey,
          choice: { provider: $.props.provider, model: $.props.model },
          options: next,
        }),
      );
};

const stashDraft = ($: ComposerStep) => {
  // Stashing clears the draft, which a file still on its way would then land in alone.
  if ($.model.previewFilesPending || $.model.skillTextRead !== null) {
    return previewFilesPendingNotice($, "stash");
  }
  if ($.reads.pendingKeys.length > 0) {
    return $.send(
      Toast.Owner,
      Toast.add({
        id: "composer-stash-pending-keys",
        variant: "info",
        title: messagesFor($.reads.i18n.locale)(
          msg("Secure or remove pending keys before stashing."),
        ),
      }),
    );
  }
  const text = $.model.draft;
  if (text.trim().length === 0 && $.model.attachments.length === 0) {
    return $.model.stash.length > 0 ? $.evolve({ panel: "stash", stashHighlight: null }) : $.model;
  }
  // A file still uploading goes into the stash as apps/web's marker, to attach again on restore.
  const files = draftFiles($.model, text);
  const stashed = new Set(files.map((file) => file.id));
  const draft = storedDraft(text, $.model.attachments, $.model.previews, $.model.imageBytes, files);
  // apps/web's stash entry keeps the context its chips cite, and the composer starts over.
  const context = draftContextOf($.model);
  return writeDraft($, "", 0, { stored: { attachments: [], previews: {} } })
    .evolve({
      annotations: [],
      threadMentions: [],
      replyTo: null,
      stashPulse: (pulse) => pulse + 1,
      attachments: [],
      previews: {},
      imageBytes: {},
      screenshots: {},
      imageKeys: {},
      reattach: [],
      pending: (list) => list.filter((entry) => !stashed.has(entry.id)),
    })
    .run(
      SaveStash.make({
        draft,
        ...(context === null ? {} : { context }),
        // apps/web: saved keys' files are on this machine, so the entry restores only here.
        ...(pastedSecretReferenceFiles(text).length > 0
          ? { secretEnvironmentId: $.props.environmentId }
          : {}),
      }),
    );
};

const draftContextOf = (
  model: Pick<ComposerModel, "annotations" | "threadMentions" | "replyTo">,
): DraftContext | null =>
  model.annotations.length === 0 && model.threadMentions.length === 0 && model.replyTo === null
    ? null
    : {
        annotations: model.annotations,
        threadMentions: model.threadMentions,
        replyTo: model.replyTo,
      };

const startVoice = ($: ComposerStep) => {
  if ($.model.voiceDisconnected !== null) {
    return explainVoiceDisconnected($, $.model.voiceDisconnected);
  }
  // apps/web: a model still downloading reopens its setup instead of starting over; one
  // downloading beside the mic already reports there.
  const setup = $.model.voiceSetup;
  if (setup?.downloading === true) {
    return $.evolve({ voiceSetup: setup.inline ? setup : { ...setup, open: true } });
  }
  // A Record again after a failure keeps the field the failed dictation was for.
  const question = $.model.voice === "failed" ? null : openQuestion($.model, $.props);
  const target = $.model.voice === "failed" ? voiceQuestionOf($.model, $.props) : question;
  const draft = target === null ? $.model.draft : target.customAnswer;
  return $.evolve({
    voice: "starting",
    voiceDraftHadText: draft.trim().length > 0,
    voiceCaptured:
      target === null ? { text: $.model.draft, ...promptSelection($.model) } : undefined,
    voiceError: null,
    uploadError: null,
    voiceTranscript: null,
    voiceStopQueued: false,
    ...($.model.voice === "failed"
      ? {}
      : {
          voiceQuestion:
            question === null
              ? null
              : { requestId: question.pending.requestId, questionId: question.question.id },
        }),
  }).run(StartVoice.make({}));
};

/**
 * apps/web's press on a mic whose chosen environment is out of reach: it explains instead of
 * recording, and never falls back to another machine the person did not choose.
 */
const explainVoiceDisconnected = ($: ComposerStep, environment: string) => {
  const m = messagesFor($.reads.i18n.locale);
  return $.send(
    Toast.Owner,
    Toast.add({
      id: VOICE_DESTINATION_DISCONNECTED_TOAST_ID,
      variant: "error",
      title: m(msg`${{ environment }} is not connected.`),
      description: m(msg("Reconnect it, or choose another place to transcribe in Voice settings.")),
    }),
  );
};

/**
 * apps/web's question voice draft: the question the dictation started on, even after the card
 * moved to another one; null once its request is answered or gone.
 */
const voiceQuestionOf = (
  model: Pick<ComposerModel, "voiceQuestion" | "questionDraft" | "shownQuestion">,
  props: ComposerProps,
) => {
  const target = model.voiceQuestion;
  const shown = openQuestion(model, props);
  if (target === null || shown === null || shown.pending.requestId !== target.requestId) {
    return null;
  }
  const index = shown.pending.questions.findIndex((entry) => entry.id === target.questionId);
  if (index < 0) return null;
  return index === shown.draft.index
    ? shown
    : questionProgress(shown.pending, { ...shown.draft, index, cursor: null });
};

const finishVoice = ($: ComposerStep) =>
  $.evolve({ voice: "transcribing", voicePress: null, voiceStopQueued: false }).run(
    $.model.voiceRaw
      ? StopRawVoice.make({ key: storageKeyOf($.props), environmentId: $.props.environmentId })
      : StopVoice.make({ key: storageKeyOf($.props) }),
  );

/**
 * apps/web's acceptsAudio: one model that hears audio, a server that takes files, and no question
 * waiting on the prompt.
 */
const acceptsAudio = (model: { readonly catalog: ComposerView["catalog"] }, props: ComposerProps) =>
  model.catalog !== null &&
  model.catalog.fileAttachmentMaxBytes !== null &&
  props.selectedModels === undefined &&
  props.pendingQuestion == null &&
  findCatalogModel(model.catalog, props.provider, props.model)?.supportsAudioInput === true;

/**
 * apps/web's raw audio: with the choice on and a model that hears audio, the mic records a WAV
 * for the draft. With the choice unset, the first press dictates and says raw audio exists.
 */
const startPromptVoice = ($: ComposerStep) => {
  const accepts = acceptsAudio(viewOf($), $.props);
  if (accepts && $.model.voiceRawChoice === true) {
    return $.evolve({
      ...VOICE_IDLE,
      voice: "starting",
      voiceRaw: true,
      voiceDraftHadText: $.model.draft.trim().length > 0,
      uploadError: null,
    }).run(StartRawVoice.make({}));
  }
  if (!accepts || $.model.voiceRawChoice !== null || $.model.voiceDisconnected !== null) {
    return startVoice($);
  }
  const m = messagesFor($.reads.i18n.locale);
  return startVoice($)
    .evolve({ voiceRawChoice: false })
    .run(DeclineRawAudio.make({}))
    .send(
      Toast.Owner,
      Toast.add({
        id: RAW_AUDIO_HINT_TOAST_ID,
        variant: "info",
        title: m(msg("This model accepts audio. You can turn on raw audio in Voice settings.")),
        timeout: 8000,
      }),
    );
};

/** A recording still starting finishes as soon as it starts, as apps/web waits on its start. */
const toggleVoice = ($: ComposerStep) => {
  switch ($.model.voice) {
    case "idle":
      return startPromptVoice($);
    case "recording":
      return finishVoice($);
    case "starting":
      return $.evolve({ voiceStopQueued: true });
    case "failed":
      return retryVoice($);
    default:
      return $.model;
  }
};

/**
 * apps/web's start after an error: a kept recording is transcribed again, otherwise a new one
 * starts for the same field.
 */
const retryVoice = ($: ComposerStep) => {
  if ($.model.voice !== "failed") return $.model;
  const recording = $.model.voiceError?.recording ?? null;
  return recording === null
    ? startVoice($)
    : $.evolve({
        voice: "transcribing",
        voiceError: null,
        voiceTranscript: null,
        voicePress: null,
        voiceStopQueued: false,
      }).run(RetryVoice.make({ key: storageKeyOf($.props), recording }));
};

const voiceOwnerRequestMessage = (request: VoiceOwnerRequest) => {
  switch (request) {
    case "stop":
      return ComposerMessage.PressedFinishVoice();
    case "cancel":
      return ComposerMessage.CancelledVoice();
    case "retry":
      return ComposerMessage.PressedRetryVoice();
    case "skip":
      return ComposerMessage.PressedSkipCleanup();
  }
};

/** The field this composer's dictation fills, for the indicator to land it in once it has left. */
const voiceTargetOf = (
  model: Pick<ComposerModel, "voiceTarget" | "voiceQuestion" | "citationComment">,
): VoiceTarget =>
  model.voiceTarget === "comment" && model.citationComment !== null
    ? { _tag: "Comment", start: model.citationComment.start }
    : model.voiceQuestion !== null
      ? { _tag: "Question", ...model.voiceQuestion }
      : { _tag: "Prompt" };

/** Names this draft as the dictation's while it runs, and takes the indicator's requests. */
const voiceOwnerSubscription = (model: ComposerView, props: ComposerProps) => {
  const key = storageKeyOf(props);
  if (key === null) return null;
  const target = voiceTargetOf(model);
  const owner: VoiceOwner = {
    key,
    thread:
      props.threadId === undefined
        ? null
        : { environmentId: props.environmentId, threadId: props.threadId },
    label: props.threadTitle ?? null,
    voice: model.voice,
    error: model.voiceError,
    target,
    transcript: model.voice === "cleaning" ? model.voiceTranscript : null,
    presented: props.onScreen !== false,
    detached: false,
    ...(model.voiceRaw ? { raw: { environmentId: props.environmentId } } : {}),
  };
  return Subscription.make(
    "voice-owner",
    [
      key,
      owner.voice,
      owner.error?.code ?? "",
      owner.label ?? "",
      String(owner.presented),
      String(model.voiceRaw),
      JSON.stringify(target),
    ].join("\u0000"),
    () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const owners = yield* VoiceOwners;
          const api = yield* ComposerApi.ComposerApi;
          return owners.claim(owner, api.voice.activity).pipe(Stream.map(voiceOwnerRequestMessage));
        }),
      ),
  );
};

/** apps/web's busyElsewhere: another draft's dictation holds the microphone. */
const voiceBusyMessages = (key: string) =>
  Stream.unwrap(
    Effect.map(VoiceOwners, (owners) =>
      owners.owner.pipe(
        // This draft's own detached dictation holds it too, until its transcript lands.
        Stream.map(
          (owner) => owner !== null && (owner.key !== key || owner.detached) && dictating(owner),
        ),
        Stream.changes,
        Stream.map((busy) => ComposerMessage.ChangedVoiceBusyElsewhere({ busy })),
      ),
    ),
  );

/**
 * A returning composer takes back its draft's detached recording, unless the indicator stopped
 * it while the draft loaded.
 */
export const adoptDetachedVoice = Effect.fn("Composer.adoptDetachedVoice")(function* (
  key: string,
  raw: boolean,
  loadDraft: Effect.Effect<Option.Option<StoredDraft>>,
) {
  const owners = yield* VoiceOwners;
  const draft = yield* loadDraft;
  if (!(yield* owners.recordingDetached(key))) return null;
  return ComposerMessage.AdoptedVoice({
    draftHadText: Option.exists(draft, (saved) => saved.text.trim().length > 0),
    raw,
  });
});

/** A draft composer's part in its draft's detached dictation, as `VoiceOwners.draft`. */
const voiceDraftMessages = (key: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const api = yield* ComposerApi.ComposerApi;
      return owners.draft(key, api.voice.recording).pipe(
        Stream.mapEffect((delivery) => {
          switch (delivery._tag) {
            case "Transcript":
              return Effect.succeed<ComposerMessage>(
                ComposerMessage.ReceivedVoiceTranscript({
                  text: delivery.text,
                  target: delivery.target,
                }),
              );
            case "Recording":
              return Effect.succeed<ComposerMessage>(
                ComposerMessage.ReceivedVoiceRecording({ file: delivery.file }),
              );
            case "Adopt":
              return adoptDetachedVoice(key, delivery.raw, api.loadDraft(key));
          }
        }),
        Stream.filter((message) => message !== null),
      );
    }),
  );

const holdsAttachments = (model: Pick<ComposerModel, "attachments" | "pending" | "reattach">) =>
  model.attachments.length > 0 || model.pending.length > 0 || model.reattach.length > 0;

/** Recording, transcribing, cleaning up, or showing its error pill: the pill holds the mic's place. */
const voiceShown = (model: Pick<ComposerModel, "voice">) =>
  dictating(model) || model.voice === "failed";

const VOICE_IDLE = {
  voice: "idle",
  voiceCaptured: undefined,
  voiceRaw: false,
  voiceError: null,
  voiceTarget: "prompt",
  voiceQuestion: null,
  voiceTranscript: null,
  voicePress: null,
  voiceStopQueued: false,
  voiceSend: null,
} as const;

/**
 * Cancel drops the recording, or abandons its transcription or cleanup. A start in flight
 * finishes first and is dropped then, so its microphone never stays open.
 */
const cancelVoice = ($: ComposerStep) =>
  $.evolve(VOICE_IDLE).run(
    Command.interrupt(StopVoice),
    Command.interrupt(StopRawVoice),
    Command.interrupt(RetryVoice),
    Command.interrupt(CleanUpVoice),
    CancelVoice.make({ key: storageKeyOf($.props) }),
  );

/**
 * apps/web: while a question is open the prompt holds its answer, so dictation fills the answer
 * it started on; once that question is answered, the transcript has nowhere to go.
 */
const insertAnswerTranscript = (
  $: ComposerStep,
  target: NonNullable<ComposerModel["voiceQuestion"]>,
  text: string,
) => {
  const question = voiceQuestionOf({ ...$.model, voiceQuestion: target }, $.props);
  if (question === null || !answerTyping(question, $.props)) return $.evolve({});
  const shown = $.model.questionDraft;
  const answer = question.customAnswer;
  const at = Math.min(question.draft.cursor ?? answer.length, answer.length);
  const spacer = at > 0 && !/\s$/.test(answer.slice(0, at)) ? " " : "";
  const next = replaceRange(answer, at, at, `${spacer}${text}`);
  const step = withdrawRestoredAnswer($, question, next.text, next.cursor);
  return shown === null || shown.index === question.draft.index
    ? step
    : step.evolve({
        questionDraft: (draft) =>
          draft === null ? draft : { ...draft, index: shown.index, cursor: shown.cursor },
      });
};

/**
 * After the transcript lands, the send held for it goes out. No speech leaves the dictation
 * failed, and the held send goes with it.
 */
const sendHeldForVoice = (held: ComposerModel["voiceSend"]) => ($: ComposerStep) =>
  held === null || $.model.voice !== "idle"
    ? $.model
    : sendOrWarn($, held.alternate, messagesFor($.reads.i18n.locale), held.variant);

/** Adds a transcript at the caret, after a space when the caret sits against a word. */
const insertTranscript = ($: ComposerStep, text: string) => {
  if (text.trim().length === 0) {
    return $.evolve({
      ...VOICE_IDLE,
      voice: "failed",
      voiceTarget: $.model.voiceTarget,
      voiceQuestion: $.model.voiceQuestion,
      voiceError: { message: msg("No speech was detected."), code: "no-speech", recording: null },
    });
  }
  const comment = $.model.citationComment;
  if ($.model.voiceTarget === "comment" && comment !== null) {
    const spacer = comment.draft.length > 0 && !/\s$/.test(comment.draft) ? " " : "";
    return $.evolve({
      ...VOICE_IDLE,
      citationComment: { ...comment, draft: `${comment.draft}${spacer}${text}` },
    });
  }
  if ($.model.voiceQuestion !== null) {
    return insertAnswerTranscript($, $.model.voiceQuestion, text).evolve(VOICE_IDLE);
  }
  // apps/web's resolveTranscriptCommit: the selection the dictation began over is replaced,
  // unless it covers the whole draft or the draft changed meanwhile.
  // apps/web: rich text keeps a heading, list marker or mark the draft ends with apart.
  const appendBoundary = viewOf($).settings.richText ? richTextAppendBoundary : undefined;
  const current = {
    ownerKey: "prompt",
    text: $.model.draft,
    selection: promptSelection($.model),
    appendBoundary,
  };
  const captured = $.model.voiceCaptured;
  const result = resolveTranscriptCommit(
    captured === undefined
      ? current
      : { ownerKey: "prompt", text: captured.text, selection: captured, appendBoundary },
    current,
    text,
    "auto",
  );
  if (result.kind !== "commit") return $.evolve(VOICE_IDLE);
  const { start, end } = result.selection;
  return editPrompt($, result.text, end).evolve({
    ...VOICE_IDLE,
    selection: start === end ? undefined : result.selection,
  });
};

/** The prompt's selection, or its caret as an empty one. */
const promptSelection = (model: ComposerModel) => {
  // apps/web reads a Select All as the whole draft, so dictating keeps a draft led by a heading.
  if (model.promptSelectsAll === true && model.selection !== undefined) {
    return { start: 0, end: model.draft.length };
  }
  const caret = Math.min(model.cursor ?? model.draft.length, model.draft.length);
  const { start, end } = model.selection ?? { start: caret, end: caret };
  return { start: Math.min(start, end), end: Math.max(start, end) };
};

/**
 * A transcript the indicator finished after this draft's composer left, landing in the field it
 * was for as apps/web's session commits it: the prompt's end, the quote's comment, or the answer.
 */
const receiveVoiceTranscript = ($: ComposerStep, text: string, target: VoiceTarget) => {
  const after = (field: string) => (field.length > 0 && !/\s$/.test(field) ? " " : "");
  switch (target._tag) {
    case "Prompt": {
      const next = `${$.model.draft}${after($.model.draft)}${text}`;
      return editPrompt($, next, next.length);
    }
    case "Comment": {
      const open = $.model.citationComment;
      if (open?.start === target.start) {
        return $.evolve({
          citationComment: { ...open, draft: `${open.draft}${after(open.draft)}${text}` },
        });
      }
      const comment = citationAt($.model.draft, target.start)?.citation.comment ?? "";
      const next = withCitationComment(
        $.model.draft,
        target.start,
        `${comment}${after(comment)}${text}`,
      );
      return next === null ? $.model : editPrompt($, next.text, next.cursor);
    }
    case "Question":
      return insertAnswerTranscript(
        $,
        { requestId: target.requestId, questionId: target.questionId },
        text,
      );
  }
};

/** apps/web's dictationDisabled: a choice-only or answered question has nowhere to put words. */
const questionBlocksVoice = ($: ComposerStep) => {
  const question = openQuestion($.model, $.props);
  return question !== null && !answerTyping(question, $.props);
};

const HOLD_THRESHOLD_MS = 300;

const NEW_VOICE_SETUP = {
  open: true,
  inline: false,
  step: "model",
  model: null,
  language: null,
  downloading: false,
  catalogFailed: false,
  error: null,
  microphones: [],
} as const;

const openWrapped = Router.push(AppRoute, AppRoute.Wrapped()).pipe(Command.asNoop);

const openVoiceSettings = Router.push(
  AppRoute,
  AppRoute.SettingsSection({ params: { section: "voice" } }),
).pipe(Command.asNoop);

/** apps/web's first-run voice setup: Settings → Voice, at "Transcribe with". */
class OpenVoiceDestinationSettings extends Command.Service<OpenVoiceDestinationSettings>()(
  "t3/ComposerOpenVoiceDestinationSettings",
  { args: {}, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) => () =>
        router
          .navigate(
            `${AppRoute.print(AppRoute.SettingsSection({ params: { section: "voice" } }))}#voice-transcription-destination`,
          )
          .pipe(Effect.as(Component.noop)),
    ),
  );
}

/** Whether letting go of the dictation chord pressed at `pressedAt` finishes the recording. */
const releaseFinishesVoice = ($: ComposerStep, pressedAt: number, at: number) => {
  const mode = viewOf($).settings.voiceShortcutMode;
  return mode === "hold" || (mode === "auto" && at - pressedAt >= HOLD_THRESHOLD_MS);
};

const requestStop = ($: ComposerStep, byShortcut: boolean) =>
  $.model.stopPhase === "pending"
    ? $
    : $.evolve({ stopPhase: "pending", stopByShortcut: byShortcut }).emit(
        ComposerEvents.RequestedStop(),
      );

/** apps/web's composerShortcutCommands and model picker keys, against this composer's state. */
const runShortcut = ($: ComposerStep, command: string) => {
  switch (command) {
    case "modelPicker.toggle":
      return toggleModelPicker($);
    case "modelPicker.previousProvider":
    case "modelPicker.nextProvider":
      return $.model.panel !== "model"
        ? $.model
        : $.evolve({
            pickerProvider: adjacentPickerTab(
              viewOf($).catalog?.providers ?? [],
              pickerTabOf(viewOf($), $.props),
              command === "modelPicker.nextProvider" ? 1 : -1,
              pickerModelOptions(viewOf($), $.props).unavailable === null ? null : $.props.provider,
            ),
            modelQuery: "",
            modelIndex: -1,
          });
    case "composer.effort":
      return frozenForVoiceSend($.model)
        ? $.model
        : $.evolve({
            panel: "model",
            modelQuery: "",
            modelIndex: -1,
            pickerProvider: null,
            pickerPermissionsOpen: false,
          });
    case "composer.mode":
      return frozenForVoiceSend($.model)
        ? $.model
        : $.evolve({
            panel: "model",
            modelQuery: "",
            modelIndex: -1,
            pickerProvider: null,
            pickerPermissionsOpen: true,
          });
    case "composer.increaseEffort":
    case "composer.decreaseEffort": {
      const catalogModel = findCatalogModel(viewOf($).catalog, $.props.provider, $.props.model);
      const step = stepReasoningEffort(
        currentDescriptors(catalogModel, optionsFor($.model, $.props)),
        command === "composer.increaseEffort" ? 1 : -1,
      );
      return step === null ? $.model : selectModelOption($, step.id, step.value);
    }
    case "composer.dictation":
      return toggleVoice($);
    case "composer.stash":
      return stashDraft($);
  }
  const jump = MODEL_JUMP_COMMANDS.indexOf(command);
  if (jump >= 0) {
    const { rows } = visibleModelRows(pickerModelOptions(viewOf($), $.props).options, {
      query: $.model.modelQuery,
      provider: pickerTabOf(viewOf($), $.props),
      favorites: viewOf($).favorites,
      expandedLegacy: $.model.expandedLegacy,
      current: modelKey($.props.provider, $.props.model),
      providers: viewOf($).catalog?.providers ?? [],
      expandedSubProviders: $.model.expandedSubProviders,
    });
    const row = rows.filter((entry) => !lockedOut(entry, $.props.lockedProviderInstance))[jump];
    return row === undefined ? $.model : pickModel($, row.provider, row.model);
  }
  return $.emit(ComposerEvents.PressedCommand({ command }));
};

export const ComposerNoDeps = ComposerDef.make({
  init: ($) => {
    const key = storageKeyOf($.props);
    // The saved draft is there from the first frame, so a long one never grows the composer late.
    const saved = key === null ? null : ComposerApi.readStoredDraft(key);
    const stickyOptions = StickyModelOptions.readOr({});
    // apps/web's draft keeps the context its chips stand for across a reload.
    const savedContext = key === null ? null : readDraftContext(key);
    return $.set({
      draft: saved?.text ?? "",
      // As apps/web, a draft opens where its caret was left this session, else at its end.
      cursor:
        key === null || saved === null
          ? null
          : (readDraftSelection(key, saved.text)?.start ?? saved.text.length),
      unsavedEdits: 0,
      promptEditSeq: 0,
      attachments: saved?.attachments ?? [],
      previews: saved?.previews ?? {},
      fullImages: {},
      imageBytes: saved?.imageBytes ?? {},
      parkedUploads: {},
      uploading: 0,
      pending: [],
      reattach: saved?.files ?? [],
      screenshots: {},
      imageKeys: {},
      uploadError: null,
      snapShotLandings: [],
      pendingSend: null,
      lastSendSeq: 0,
      previewing: null,
      folderPickable: false,
      dismissedTrigger: null,
      caretClosedTrigger: null,
      continuedTrigger: null,
      menuIndex: 0,
      menuHovered: false,
      fileQuery: null,
      fileResults: [],
      threadQuery: null,
      threadResults: [],
      projectResults: [],
      threadMentions: savedContext?.threadMentions ?? [],
      annotations: savedContext?.annotations ?? [],
      retainedReviewComments: [],
      retainedFiles: [],
      sendAfterUpload: false,
      previewFilesPending: false,
      skillTextRead: null,
      threadShortcuts: {},
      holdingRestoreKey: false,
      composerFocused: false,
      promptFocused: false,
      mobileViewport: false,
      softwareKeyboard: false,
      coarsePointer: false,
      citationComment: null,
      citationAnchor: null,
      contextDetails: null,
      pullRequestCard: null,
      stashHighlight: null,
      panel: "none",
      modelQuery: "",
      pickerProvider: null,
      modelIndex: -1,
      pickerPermissionsOpen: false,
      expandedLegacy: [],
      expandedSubProviders: [],
      defaultRuntimeMode: "full-access",
      // A new draft starts on the sticky model with its remembered traits, as apps/web's does.
      optionsByModel: $.props.threadId === undefined ? stickyOptions : {},
      stickyOptions,
      runtimeModeOverride:
        key === null || $.props.threadId === undefined ? null : runtimeModePickOf(key),
      freshSession: false,
      keepFullHistory: false,
      suggestion: null,
      voice: "unavailable",
      voiceNoDestination: false,
      voiceDisconnected: null,
      voiceError: null,
      voiceTranscript: null,
      voiceStopQueued: false,
      voiceSend: null,
      voiceRawChoice: null,
      voiceRaw: false,
      voicePress: null,
      voiceSetup: null,
      stash: [],
      stashPulse: 0,
      securingKeys: false,
      secureQueued: null,
      addingSecret: null,
      dragActive: false,
      historyIndex: null,
      historyLoading: null,
      reconnectGraceFor: null,
      dismissedServerUpdate: null,
      disconnectOfferedFor: null,
      limitRecovery: null,
      passedRecoveryDeadlines: [],
      recoveryPending: null,
      providerStatus: null,
      codexCliNotice: null,
      providerRefreshing: false,
      projectClone: null,
      replacing: null,
      stopPhase: null,
      stopByShortcut: false,
      sendPress: null,
      alternateHeld: false,
      questionDraft: null,
      questionOptionsFocused: false,
      replyTo: savedContext?.replyTo ?? null,
      voiceTarget: "prompt",
      voiceQuestion: null,
      voiceBusyElsewhere: false,
      voiceDraftHadText: false,
      dismissedFallback: Option.getOrNull(fallbackNoticeDismissal($.props.environmentId).read()),
      scannedWorkspaces: [],
      permissionsOverflow: false,
      permissionsCompact: false,
      usageLimits: null,
      typingEdits: 0,
      shownQuestion: null,
      heldQuestion: null,
      setAsideAnswers: [],
      questionAttachments: [],
      questionImports: [],
      limitHeld: [],
    }).run(
      LoadComposerState.make({ draftKey: key }),
      CheckFolderPicking.make({ environmentId: $.props.environmentId }),
    );
  },
  update: {
    ReceivedInsert: ($, { seq, text, thread, attachments, restore, context, replyTo }) => {
      const inserted = thread === undefined ? text : threadReference($.props.environmentId, thread);
      const current = $.model.draft;
      const next =
        inserted.length === 0 && thread === undefined
          ? current
          : current.trim().length === 0
            ? inserted
            : thread === undefined
              ? `${current.trimEnd()}\n\n${inserted}`
              : `${current.trimEnd()} ${inserted}`;
      const fitted =
        attachments === undefined ? null : fitReturnedAttachments($, attachments, next);
      const draftText = fitted?.text ?? next;
      const inserting = writeDraft($, draftText, draftText.length)
        .evolve({
          panel: "none",
          ...(replyTo === undefined || $.model.replyTo !== null ? {} : { replyTo }),
          ...(fitted === null
            ? {}
            : { attachments: (current) => [...current, ...fitted.returned] }),
        })
        .emit(ComposerEvents.HandledRequest({ seq }));
      const step =
        fitted === null || fitted.dropped.length === 0
          ? inserting
          : inserting.send(
              Toast.Owner,
              notRestoredToast(messagesFor($.reads.i18n.locale), fitted.dropped),
            );
      if (thread !== undefined) return step.evolve({ threadMentions: withMention(thread) });
      // apps/web's rewind: terminal excerpts and diff comments go back under their chips; one
      // the draft already holds keeps it.
      const cited = new Set(
        collectComposerContextReferences(draftText).map((ref) => ref.contextId),
      );
      const restoredContext = (context ?? []).filter(
        (record) =>
          cited.has(record.contextId) &&
          !$.model.annotations.some((held) => held.contextId === record.contextId),
      );
      const withContext =
        restoredContext.length === 0
          ? step
          : step.evolve({ annotations: (held) => [...held, ...restoredContext] });
      if (restore === undefined || restore.length === 0) return withContext;
      // apps/web's rewind: the message's files go back in the draft, under their old chips.
      const { fields, uploads } = intake(
        $,
        messagesFor($.reads.i18n.locale),
        restore.map((entry) => entry.file),
        {
          draft: draftText,
          replaces: restore.map((entry) => entry.replaces),
          annotations: restore.map((entry) => entry.annotation),
        },
      );
      return withContext.evolve(fields).run(...uploads);
    },
    ReceivedRoomCheck: ($, { seq, count }) => {
      const m = messagesFor($.reads.i18n.locale);
      const error =
        $.model.pending.some((entry) => entry.status === "uploading") || $.model.uploading > 0
          ? m(msg("Wait for attachments to finish preparing before rewinding."))
          : $.model.attachments.length + $.model.pending.length + count >
              PROVIDER_SEND_TURN_MAX_ATTACHMENTS
            ? m(msg("Make room for this message's attachments in the composer before rewinding."))
            : null;
      return $.emit(ComposerEvents.CheckedRoom({ error })).emit(
        ComposerEvents.HandledRequest({ seq }),
      );
    },
    ReceivedFocusRequest: ($, { seq }) =>
      $.run(focusPrompt()).emit(ComposerEvents.HandledRequest({ seq })),
    ReceivedConsumeForkRequest: (
      $,
      { seq, expected, rangeStart, rangeEnd, sourceThreadId, runId },
    ) => {
      const handled = ComposerEvents.HandledRequest({ seq });
      if ($.model.draft !== expected || !holdsOnlyText($.model)) return $.emit(handled);
      const next = replaceRange(expected, rangeStart, rangeEnd, "");
      return writeDraft($, next.text, next.cursor)
        .emit(ComposerEvents.ConfirmedFork({ sourceThreadId, runId }))
        .emit(handled);
    },
    ReceivedArtifactTemplateRequest: ($, { seq, template }) => {
      const prompt = codexArtifactTemplatePromptToAppend($.model.draft, template);
      const draft = $.model.draft;
      // apps/web's insertTextAtEnd with ensureLeadingBoundary.
      const next = prompt === null ? null : `${draft}${/(^|\s)$/.test(draft) ? "" : " "}${prompt}`;
      const step = next === null ? $ : writeDraft($, next, next.length);
      return step.run(focusPrompt()).emit(ComposerEvents.HandledRequest({ seq }));
    },
    ReceivedPendingFileDrops: ($) => {
      const key = storageKeyOf($.props);
      const files = $.reads.pendingDrops;
      return key === null || files.length === 0
        ? $.model
        : takePendingFileDrops($, files).run(PendingFileDrops.set(key, []));
    },
    ReceivedReturnedQuestions: ($) => {
      const key = storageKeyOf($.props);
      const returned = $.reads.returnedQuestions;
      // A composer still loading its draft takes them once it has loaded.
      if (key === null || returned.length === 0) return $.model;
      if ($.model.shownQuestion === null && $.model.heldQuestion === null) return $.model;
      return takeReturnedQuestions($, returned).run(ReturnedQuestionAnswers.set(key, []));
    },
    ReceivedAttachRequest: ($, { seq, files }) =>
      $.combine(
        ($) => $.emit(ComposerEvents.HandledRequest({ seq })),
        ($) =>
          $.run(
            ResolveComposerDrop.make({
              files,
              environmentId: $.props.environmentId,
              locale: $.reads.i18n.locale ?? "en",
            }).pipe(Command.map((drop) => ComposerMessage.ResolvedDrop(drop))),
          ),
      ),
    ReceivedSendQueuedRequest: ($, { seq, text }) => {
      const handled = ComposerEvents.HandledRequest({ seq });
      if (!canSendDirectly($.props))
        return appMessageFailed($, messagesFor($.reads.i18n.locale), null).emit(handled);
      return $.emit(handled).run(
        SendQueuedMessage.make({
          input: {
            threadId: $.props.threadId,
            text,
            provider: $.props.provider,
            model: $.props.model,
            modelOptions: [
              ...explicitSelections(
                findCatalogModel(viewOf($).catalog, $.props.provider, $.props.model),
                optionsFor($.model, $.props),
              ),
            ],
            attachments: [],
            dispatchMode: "queue",
            freshContext: false,
            threadMentions: [],
            compactFirst: false,
          },
        }),
      );
    },
    // apps/web's sendStandaloneCommand: nothing goes while a send is on its way or without a
    // provider to take it.
    ReceivedSendCommandRequest: ($, { seq, text, failureMessage }) => {
      const handled = $.emit(ComposerEvents.HandledRequest({ seq }));
      const catalog = viewOf($).catalog;
      if (
        !canSendDirectly($.props) ||
        $.props.isSending ||
        catalog === null ||
        findCatalogProvider(catalog, $.props.provider) === undefined
      ) {
        return handled;
      }
      return handled.run(
        SendPrompt.make({
          input: {
            threadId: $.props.threadId,
            text,
            provider: $.props.provider,
            model: $.props.model,
            modelOptions: [
              ...explicitSelections(
                findCatalogModel(catalog, $.props.provider, $.props.model),
                optionsFor($.model, $.props),
              ),
            ],
            attachments: [],
            dispatchMode: "auto",
            freshContext: false,
            threadMentions: [],
            compactFirst: false,
            ...nextTurnOf($.model, $.props),
          },
          queuedKey: threadKeyOf($.props),
          standalone: { failureMessage, locale: $.reads.i18n.locale },
          ...reloadSkillsOf(text, $.props),
        }),
      );
    },
    FailedSendCommand: ($, { message }) => $.emit(ComposerEvents.FailedSendCommand({ message })),
    ReceivedPlacePromptRequest: ($, { seq, text, hiddenCharacters, replace }) => {
      const m = messagesFor($.reads.i18n.locale);
      // The Replace action comes after the link already warned.
      return hiddenCharacters === 0 || replace
        ? placeLinkedPrompt($, m, text, replace).emit(ComposerEvents.HandledRequest({ seq }))
        : $.combine(
            ($) => $.send(Toast.Owner, hiddenCharactersWarning(m, hiddenCharacters)),
            ($) => placeLinkedPrompt($, m, text, replace),
            ($) => $.emit(ComposerEvents.HandledRequest({ seq })),
          );
    },
    ReceivedLinkedPromptFailure: ($, { seq, message }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "composer-linked-prompt-failed",
          variant: "error",
          title: m(msg("Could not open the linked prompt")),
          description: message,
        }),
      ).emit(ComposerEvents.HandledRequest({ seq }));
    },
    FailedSendQueued: ($, { message }) =>
      appMessageFailed($, messagesFor($.reads.i18n.locale), message),
    ReceivedReplyRequest: ($, { seq, response }) => {
      const handled = $.emit(ComposerEvents.HandledRequest({ seq }));
      // apps/web: an open question owns the composer, and its answer would not carry the reply.
      if (openQuestion($.model, $.props) !== null) {
        const m = messagesFor($.reads.i18n.locale);
        return handled.send(
          Toast.Owner,
          Toast.add({
            id: "composer-not-ready",
            variant: "warning",
            title: m(msg("The composer is not ready")),
            description: m(msg("Try replying after the connection or pending input is resolved.")),
          }),
        );
      }
      return handled.evolve({ replyTo: response }).run(focusPrompt());
    },
    CancelledReply: ($) => $.evolve({ replyTo: null }),
    PressedReplySource: ($) =>
      $.model.replyTo === null
        ? $.model
        : $.run(OpenCitationSource.make({ path: citationPath($.model.replyTo.citation) })),
    FinishedWorkspaceScan: ($, { key }) =>
      $.model.scannedWorkspaces.includes(key)
        ? $.model
        : $.evolve({ scannedWorkspaces: [...$.model.scannedWorkspaces, key] }),
    ReceivedPasteRequest: ($, { seq, text, asText }) =>
      $.combine(
        ($) => $.emit(ComposerEvents.HandledRequest({ seq })),
        ($) => pasteAtEnd($, messagesFor($.reads.i18n.locale), text, asText),
      ),
    UpdatedDraft: ($, { value }) => {
      const previous = $.model.cursor;
      const cursor =
        previous === null
          ? value.length
          : Math.max(0, Math.min(value.length, previous + (value.length - $.model.draft.length)));
      // Typing in the prompt returns focus from any open panel.
      return writeDraft($, value, cursor, { typed: true }).evolve({ panel: "none" });
    },
    CompletedLoadComposerState: (
      $,
      { draft, stash, held, heldFailures, drops, returned, followUp },
    ) =>
      $.combine(
        ($) =>
          $.evolve({
            stash,
            // A follow-up draft stays one in the composer that comes back to it.
            ...(followUp === true &&
            ($.model.draft.trim().length > 0 || $.model.attachments.length > 0)
              ? { followUpDraftKey: storageKeyOf($.props) }
              : {}),
            ...(draft !== null && $.model.draft.length === 0 && $.model.attachments.length === 0
              ? {
                  draft: draft.text,
                  attachments: draft.attachments,
                  previews: draft.previews ?? {},
                  imageBytes: draft.imageBytes ?? {},
                  reattach: draft.files ?? [],
                  cursor: draft.text.length,
                }
              : {}),
          }),
        ($) =>
          restageSavedImages(
            $,
            lazyMessages(() => $.reads.i18n.locale),
            held,
          ),
        // A held send that failed while this draft was away comes back now.
        ($) => takeBackHeldSends($, heldFailures ?? []),
        ($) => (drops === undefined ? $.model : takePendingFileDrops($, drops)),
        ($) => (returned === undefined ? $.model : takeReturnedQuestions($, returned)),
      ),
    MovedCaret: ($, { cursor }) => moveCaret($, cursor),
    EditedPrompt: ($, edit) =>
      // Even a refused report is taken, so the editor then shows the draft it was refused for.
      $.combine(
        ($) =>
          $.evolve({
            promptEditSeq: edit.seq,
            promptSelectsAll: edit.selectsAll === true ? true : undefined,
          }),
        ($) => takePromptEdit($, edit),
      ),
    TypedAwayFromPrompt: ($, { key }) => {
      const question = openQuestion($.model, $.props);
      if (question !== null) {
        if (!answerTyping(question, $.props)) return $.model;
        const answer = question.customAnswer + key;
        return $.evolve({ questionDraft: typeAnswer(question, answer, answer.length) }).run(
          focusPrompt(),
        );
      }
      const value = $.model.draft + key;
      return writeDraft($, value, value.length, { placeCaret: true, typed: true }).evolve({
        panel: "none",
        ...triggerStateAfterEdit(
          value,
          value.length,
          $.model.dismissedTrigger,
          continuedTriggerAfterEdit($.model, value, value.length),
        ),
      });
    },
    PausedTyping: saveDraftNow,
    HidPage: saveDraftNow,
    PressedEditKey: ($, { text, cursor }) => {
      const question = openQuestion($.model, $.props);
      if (question === null) return editPrompt($, text, cursor);
      return answerTyping(question, $.props)
        ? $.evolve({ questionDraft: typeAnswer(question, text, cursor) }).run(focusPrompt())
        : $.model;
    },
    PickedQuestionOption: ($, { value }) => {
      const question = openQuestion($.model, $.props);
      if (
        question === null ||
        !question.pending.canRespond ||
        $.props.answeringQuestion === true ||
        !question.question.options.some((option) => option.value === value)
      ) {
        return $.model;
      }
      return pickQuestionOption($, messagesFor($.reads.i18n.locale), question, value);
    },
    ElapsedOptionPause: ($, { requestId, questionId }) => {
      const question = openQuestion($.model, $.props);
      // apps/web: an answer typed after the pick replaces the option, so the question stays.
      if (
        question === null ||
        question.pending.requestId !== requestId ||
        question.question.id !== questionId ||
        question.customAnswer.length > 0
      ) {
        return $.model;
      }
      // apps/web: the next question's options replace the focused one, so focus would fall to
      // <body>; it moves to the next question's picked option, or its first.
      return $.model.questionOptionsFocused && !question.isLast
        ? $.combine(
            ($) => advanceQuestion($, question),
            ($) => $.run(HtmlCommand.focus(QuestionOptionRef, silent)),
          )
        : advanceQuestion($, question);
    },
    FocusedQuestionOptions: ($) =>
      $.model.questionOptionsFocused ? $.model : $.evolve({ questionOptionsFocused: true }),
    LeftQuestionOptions: ($) =>
      $.model.questionOptionsFocused ? $.evolve({ questionOptionsFocused: false }) : $.model,
    ToggledQuestionOptions: ($) => {
      const question = openQuestion($.model, $.props);
      if (question === null) return $.model;
      const collapsed = question.draft.collapsed === question.question.id;
      return $.evolve({
        questionDraft: { ...question.draft, collapsed: collapsed ? null : question.question.id },
      });
    },
    PressedPreviousQuestion: ($) => {
      const question = openQuestion($.model, $.props);
      return question === null || $.props.answeringQuestion === true
        ? $.model
        : $.evolve({ questionDraft: moveToQuestion(question, question.draft.index - 1) });
    },
    PressedDismissQuestion: ($) => {
      const question = $.props.pendingQuestion;
      return question == null || !question.dismissible || $.props.answeringQuestion === true
        ? $.model
        : // apps/web: a picked option's pause ends with the dismissal, even one the server refuses.
          $.emit(ComposerEvents.DismissedQuestion({ requestId: question.requestId })).run(
            Command.interrupt(WaitBeforeAdvance),
          );
    },
    PressedMention: ($, { path }) => $.emit(ComposerEvents.RequestedOpenFile({ path })),
    PressedQuestionFileLink: ($, link) => $.emit(ComposerEvents.RequestedOpenFileLink(link)),
    PressedQuestionPath: ($, path) => $.emit(ComposerEvents.RequestedOpenPath(path)),
    AnchoredCitation: ($, { start }) => {
      const step = $.evolve({ citationAnchor: start });
      const open = $.model.citationComment;
      // The popover focuses the comment once it shows; a focus from here lands before that and is
      // lost. This only puts the caret at the end of what the comment holds.
      return start === null ||
        open === null ||
        open.start !== start ||
        $.model.citationAnchor === start
        ? step
        : step.run(HtmlCommand.select(CitationCommentRef, silent, { start: open.draft.length }));
    },
    // The key can beat the editor's last edits here, so the editor answers with what it shows.
    PressedSendKey: ($, { alternate, variant }) =>
      $.evolve({
        pendingSend: {
          seq: ($.model.pendingSend?.seq ?? $.model.lastSendSeq) + 1,
          alternate,
          ...(variant === undefined ? {} : { variant }),
        },
      }),
    ReceivedPromptToSend: ($, { seq, value, cursor }) => {
      const pending = $.model.pendingSend;
      if (pending === null || pending.seq !== seq) return $.model;
      return $.combine(
        ($) => $.evolve({ pendingSend: null, lastSendSeq: seq }),
        ($) => {
          // While a question is open the editor shows its answer, not the thread's draft.
          const question = openQuestion($.model, $.props);
          if (question === null) {
            return value === $.model.draft ? $.model : writeDraft($, value, cursor);
          }
          return value === question.customAnswer || !answerTyping(question, $.props)
            ? $.model
            : withdrawRestoredAnswer($, question, value, cursor);
        },
        ($) => sendOrWarn($, pending.alternate, messagesFor($.reads.i18n.locale), pending.variant),
      );
    },
    PressedShortcut: ($, { command }) => runShortcut($, command),
    // apps/web: the action that took Stop's place ignores clicks for a moment.
    PressedSend: ($, { alternate, press }) =>
      $.model.stopPhase === "landed"
        ? $.model
        : $.combine(
            ($) => ($.model.sendPress === press ? $.model : $.evolve({ sendPress: press })),
            ($) => sendOrWarn($, alternate, messagesFor($.reads.i18n.locale)),
          ),
    // apps/web: Stop takes the clicked action's place, so the second half of a double click
    // lands on it. The send's press expires after the guard's time limit.
    PressedStop: ($, { press }) =>
      press !== null &&
      $.model.sendPress !== null &&
      stopPressRepeatsSend({ ...$.model.sendPress, at: 0 }, { ...press, at: 0 })
        ? $.model
        : requestStop($, false),
    ExpiredSendPress: ($) => ($.model.sendPress === null ? $.model : $.evolve({ sendPress: null })),
    ReceivedStopRequest: ($, { seq }) =>
      requestStop($, true).emit(ComposerEvents.HandledRequest({ seq })),
    ChangedFollowUpDraft: ($, { key }) => {
      const previous = $.model.followUpDraftKey ?? null;
      return $.evolve({ followUpDraftKey: key }).run(
        ...(previous === null || previous === key ? [] : [FollowUpDrafts.set(previous, false)]),
        ...(key === null ? [] : [FollowUpDrafts.set(key, true)]),
      );
    },
    ElapsedStopWait: ($) =>
      $.model.stopPhase === "pending" ? $.evolve({ stopPhase: "timedOut" }) : $.model,
    StoppedRun: ($) =>
      $.model.stopPhase === "pending" || $.model.stopPhase === "timedOut"
        ? $.evolve({ stopPhase: $.model.stopByShortcut ? null : "landed" })
        : $.model,
    EndedStopGuard: ($) =>
      $.model.stopPhase === "landed" ? $.evolve({ stopPhase: null }) : $.model,
    ChangedAlternateModifier: ($, { held }) =>
      $.model.alternateHeld === held ? $.model : $.evolve({ alternateHeld: held }),
    PressedAttach: ($) =>
      ($.model.panel === "attach" ? $.evolve({ panel: "none" }) : $).run(pickFiles()),
    MovedMenuHighlight: ($, { delta }) =>
      $.evolve({ menuIndex: (i) => i + delta, menuHovered: false }),
    PickedMenuItem: ($, { id }) => {
      const item = menuStateOf(viewOf($), $.props, $.queries).items.find(
        (entry) => entry.id === id,
      );
      return item ? applyMenuItem($, item, $.queries) : $.model;
    },
    DismissedMenu: ($) => {
      const { trigger } = menuStateOf(viewOf($), $.props, $.queries);
      return trigger ? $.evolve({ dismissedTrigger: triggerKey(trigger) }) : $.model;
    },
    PressedModelSearchEscape: ($) =>
      $.evolve({ panel: "none", modelQuery: "", modelIndex: -1 }).run(focusPrompt()),
    DismissedPanels: ($) =>
      $.evolve({
        panel: "none",
        modelQuery: "",
        modelIndex: -1,
        pickerPermissionsOpen: false,
        modelOpenedOnPress: false,
      }),
    PressedModelTrigger: ($) =>
      $.model.panel === "model"
        ? $.model
        : toggleModelPicker($).evolve({ modelOpenedOnPress: true }),
    // The release of the press that opened the picker clicks its trigger too; that one keeps it.
    ClickedOpenModelTrigger: ($) =>
      $.model.modelOpenedOnPress === true
        ? $.evolve({ modelOpenedOnPress: false })
        : $.evolve({
            panel: "none",
            modelQuery: "",
            modelIndex: -1,
            pickerPermissionsOpen: false,
          }),
    // apps/web's composer menu finalFocus: the prompt in the composer's own window takes focus.
    ClosedComposerMenu: ($, { refocus }) => {
      const step = $.evolve({
        panel: "none",
        modelQuery: "",
        modelIndex: -1,
        pickerPermissionsOpen: false,
      });
      return refocus ? step.run(focusPrompt()) : step;
    },
    HoveredMenuItem: ($, { index }) =>
      index === $.model.menuIndex ? $.model : $.evolve({ menuIndex: index, menuHovered: true }),
    RequestedOpenPanel: ($, { panel }) =>
      ((panel === "runtime" || panel === "overflow") && $.props.runtimeMode === undefined) ||
      (panel !== "stash" && frozenForVoiceSend($.model))
        ? $.model
        : $.evolve({
            panel,
            modelQuery: "",
            modelIndex: -1,
            pickerProvider: null,
            modelOpenedOnPress: false,
            ...(panel === "model" ? { expandedSubProviders: openedSubProviders($) } : {}),
          }),
    // apps/web's addComposerAttachmentsAndFocus: the prompt takes focus back from the picker.
    ChoseFiles: ($, { files }) =>
      files.length === 0
        ? $.model
        : $.combine(
            ($) => uploadFiles($, messagesFor($.reads.i18n.locale), files),
            ($) => $.run(focusPrompt()),
          ),
    DroppedFiles: ($, { files, selection }) =>
      $.evolve({ dragActive: false }).run(
        ResolveComposerDrop.make({
          files,
          environmentId: $.props.environmentId,
          locale: $.reads.i18n.locale ?? "en",
        }).pipe(
          Command.map((drop) =>
            ComposerMessage.ResolvedDrop(selection === undefined ? drop : { ...drop, selection }),
          ),
        ),
      ),
    ResolvedDrop: ($, { files, mentions, errors, selection }) =>
      $.combine(
        ($) =>
          uploadFiles(
            $,
            messagesFor($.reads.i18n.locale),
            files,
            selection === undefined || selection.end <= selection.start ? {} : { selection },
          ),
        ($) => {
          if (mentions.length === 0) return $.model;
          const current = $.model.draft;
          const added = `${mentions.join(" ")} `;
          const next =
            current.trim().length === 0 ? added : `${current.replace(/\s+$/, "")} ${added}`;
          return writeDraft($, next, next.length);
        },
        ($) => (errors.length === 0 ? $.model : $.evolve({ uploadError: errors.join(" ") })),
        ($) => (files.length === 0 && mentions.length === 0 ? $.model : $.run(focusPrompt())),
      ),
    ResolvedLocalFilePaths: ($, { paths, errors, uploads }) =>
      $.combine(
        ($) => (paths.length === 0 ? $.model : insertLocalPaths($, paths)),
        ($) => (errors.length === 0 ? $.model : $.evolve({ uploadError: errors.join(" ") })),
        ($) => (paths.length === 0 ? $.model : $.run(focusPrompt())),
        ...uploadLateFiles(uploads),
      ),
    // An annotation's Send waits for its screenshot, as apps/web sends both in one message.
    ReceivedPreviewDelivery: ($, { files, localPaths, annotation, send }) =>
      $.combine(
        ($) => (annotation === null ? $.model : citeAnnotation($, annotation)),
        // apps/web keeps an annotation's screenshot behind its chip: no tile, no reference.
        ($) =>
          uploadFiles(
            $,
            messagesFor($.reads.i18n.locale),
            files,
            annotation === null
              ? localPaths === undefined
                ? {}
                : { localPaths }
              : { annotation: annotation.contextId },
          ),
        ($) =>
          !send
            ? $.model
            : $.model.uploading > 0
              ? $.evolve({ sendAfterUpload: true })
              : submit($, false),
      ),
    // apps/web stages a previewed file without taking focus from the preview.
    ReceivedPreviewFile: ($, { file }) => uploadFiles($, messagesFor($.reads.i18n.locale), [file]),
    FailedPreviewFile: ($, { error }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "composer-preview-file",
          variant: "error",
          title: m(msg("Unable to add to chat")),
          description:
            error === null ? m(msg("The attachment is unavailable.")) : resolveMarkedText(error, m),
        }),
      );
    },
    RefusedPreviewFile: ($) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "composer-preview-file",
          variant: "error",
          title: m(msg("Unable to add to chat")),
          description: m(msg("The chat isn't ready to accept input right now.")),
        }),
      );
    },
    ChangedPreviewFilesPending: ($, { pending }) => $.evolve({ previewFilesPending: pending }),
    ReadSkillText: ($, { instructions }) => landSkillText($, instructions),
    ChangedThreadShortcuts: ($, { values }) => $.evolve({ threadShortcuts: values }),
    PastedLongText: ($, { text, selection }) =>
      attachLongPaste($, messagesFor($.reads.i18n.locale), text, selection),
    PastedTooLarge: ($, { reason }) => pasteTooLarge($, messagesFor($.reads.i18n.locale), reason),
    ...pendingKeyMessages,
    PastedUnreadyImage: ($) =>
      $.evolve({
        uploadError: messagesFor($.reads.i18n.locale)(
          msg("The pasted image has not finished copying. Paste again in a moment."),
        ),
      }),
    PastedContext: ($, { text, context, selection }) =>
      $.run(
        PreparePastedContext.make({
          environmentId: $.props.environmentId,
          text,
          context,
          selection,
          draft: openQuestion($.model, $.props)?.customAnswer ?? $.model.draft,
          readLinks: pastedForeignThreads({ text, context }, $.props.environmentId),
        }),
      ),
    PreparedPastedContext: ($, prepared) => pasteContext($, prepared),
    ReceivedPastedAttachment: ($, { contextId, annotation, file }) => {
      const held = heldQuestionImport($, contextId);
      if (held !== undefined) return landQuestionImport($, held, file);
      return $.combine(
        ($) => $.evolve({ uploading: Math.max(0, $.model.uploading - 1) }),
        ($) => {
          // apps/web: a chip removed while its bytes were on their way takes nothing in.
          const owned =
            annotation === null
              ? collectComposerContextReferences($.model.draft).some(
                  (reference) => reference.contextId === contextId,
                )
              : $.model.annotations.some((entry) => entry.contextId === annotation);
          if (!owned) return $.model;
          const { fields, uploads } = intake(
            $,
            messagesFor($.reads.i18n.locale),
            [file],
            // apps/web compares a pasted file's bytes with a held one of its name, type and
            // size: it uploads, and lands as a repeat of the held one when the bytes match.
            annotation === null ? { replaces: [[contextId]] } : { annotation },
          );
          return $.evolve(fields).run(...uploads);
        },
        ($) => (sendArmed($) ? submit($, false) : $.model),
        ($) => (sendArmed($) ? $.evolve({ sendAfterUpload: false }) : $.model),
      );
    },
    FailedPastedAttachment: ($, { contextId, name, reason }) => {
      const m = messagesFor($.reads.i18n.locale);
      const held = heldQuestionImport($, contextId);
      // A download held for an answer counts against neither the draft nor its send.
      const step =
        held === undefined
          ? $.evolve({
              uploading: Math.max(0, $.model.uploading - 1),
              // apps/web cancels a held send when one of its files cannot come.
              sendAfterUpload: false,
            })
          : $.evolve({ questionImports: (list) => list.filter((entry) => entry !== held) });
      if (held !== undefined && !held.live) return step;
      return step.send(
        Toast.Owner,
        Toast.add({
          id: `composer-paste-import:${name}`,
          variant: "error",
          title: m(msg`Couldn't bring ${{ name }} into this message`),
          description: m(
            msg`${{ reason: m(PASTED_ATTACHMENT_FAILURES[reason]) }} Remove the chip or attach the file again.`,
          ),
        }),
      );
    },
    SucceededUploadFile: ($, payload) => {
      // An upload the file limit stopped was dropped; it starts over once the file fits.
      if (payload.pendingId !== undefined && $.model.limitHeld.includes(payload.pendingId)) {
        return payload.fullUrl === undefined
          ? $.model
          : $.run(RevokePreview.make({ url: payload.fullUrl }));
      }
      // An answer's file lands in its question's list, not the thread's draft.
      const asked = questionAttachment($, payload.pendingId);
      if (asked !== undefined) {
        const fullUrl = payload.fullUrl;
        return updateQuestionAttachment($, asked.id, (entry) => ({
          ...entry,
          status: "ready",
          error: null,
          uploaded: payload.attachment,
          previewUrl: payload.previewUrl,
          ...(payload.dedupKey === undefined ? {} : { dedupKey: payload.dedupKey }),
          ...(payload.dataUrl === undefined ? {} : { dataUrl: payload.dataUrl }),
        })).run(
          ...(fullUrl === undefined || fullUrl === payload.previewUrl
            ? []
            : [RevokePreview.make({ url: fullUrl })]),
        );
      }
      const entry =
        payload.pendingId === undefined
          ? undefined
          : $.model.pending.find((candidate) => candidate.id === payload.pendingId);
      // A tile removed while it uploaded is gone; its result is dropped.
      if (payload.pendingId !== undefined && entry === undefined) {
        return payload.fullUrl === undefined
          ? $.model
          : $.run(RevokePreview.make({ url: payload.fullUrl }));
      }
      const replacedUrl = entry?.previewUrl?.startsWith("blob:") === true ? entry.previewUrl : null;
      const fullUrl = payload.fullUrl;
      return $.combine(
        ($) =>
          fullUrl === undefined
            ? $.model
            : $.evolve({ fullImages: (map) => ({ ...map, [payload.attachment.id]: fullUrl }) }),
        ($) => (replacedUrl === null ? $.model : $.run(RevokePreview.make({ url: replacedUrl }))),
        ($) =>
          payload.pendingId === undefined
            ? succeededUpload($, payload)
            : succeededPendingUpload(
                $,
                messagesFor($.reads.i18n.locale),
                payload.pendingId,
                payload,
              ),
        ($) => {
          const source = $.model.snapShotLandings.find(
            (landing) => landing.id === payload.snapShotId,
          )?.source;
          return source === undefined
            ? $.model
            : $.evolve({
                attachments: (list) =>
                  list.map((attachment) =>
                    attachment.id === payload.attachment.id
                      ? { ...attachment, source }
                      : attachment,
                  ),
              });
        },
        ($) => endSnapShotLanding($, payload.snapShotId),
        ($) =>
          payload.pendingId === undefined
            ? $.model
            : noteSetAsideUpload($, payload.pendingId, payload.attachment, payload.previewUrl),
        ($) => rekeyParkedUpload($, payload.pendingId, payload.attachment.id),
        ($) => (sendArmed($) ? submit($, false) : $.model),
        ($) => (sendArmed($) ? $.evolve({ sendAfterUpload: false }) : $.model),
      );
    },
    FailedUploadFile: ($, { message, snapShotId, pendingId, refused }) =>
      pendingId !== undefined && $.model.limitHeld.includes(pendingId)
        ? $.model
        : questionAttachment($, pendingId) !== undefined && pendingId !== undefined
          ? // A refused answer file leaves; a failed one keeps its tile with Retry.
            updateQuestionAttachment($, pendingId, (entry) =>
              refused === true ? null : { ...entry, status: "failed", error: message },
            ).evolve(refused === true ? { uploadError: message } : {})
          : pendingId !== undefined && !$.model.pending.some((entry) => entry.id === pendingId)
            ? $.model
            : $.combine(
                // A failed upload keeps its tile with Retry; a refused file leaves, as apps/web's intake.
                ($) =>
                  flushPending(
                    $,
                    messagesFor($.reads.i18n.locale),
                    $.model.pending.flatMap((entry) =>
                      entry.id !== pendingId
                        ? [entry]
                        : refused === true
                          ? []
                          : [{ ...entry, status: "failed" as const, error: message }],
                    ),
                    Math.max(0, $.model.uploading - 1),
                    refused === true && pendingId !== undefined
                      ? $.model.pending.flatMap((entry) =>
                          entry.id === pendingId ? [pendingChipId(entry)] : [],
                        )
                      : [],
                  ),
                ($) =>
                  pendingId === undefined || refused === true
                    ? $.evolve({ uploadError: message })
                    : $.model,
                ($) => endSnapShotLanding($, snapShotId),
                // apps/web cancels a held send when one of its files is refused.
                ($) => (refused === true ? $.evolve({ sendAfterUpload: false }) : $.model),
                ($) => (sendArmed($) ? submit($, false) : $.model),
                ($) => (sendArmed($) ? $.evolve({ sendAfterUpload: false }) : $.model),
              ),
    ReadDraftImage: ($, { id, dataUrl }) => {
      if (!$.model.pending.some((entry) => entry.id === id)) {
        return $.model.questionAttachments.some(
          (entry) => entry.id === id && entry.dataUrl === undefined,
        )
          ? $.evolve({
              questionAttachments: (list) =>
                list.map((entry) => (entry.id === id ? { ...entry, dataUrl } : entry)),
            })
          : $.model;
      }
      const pending = $.model.pending.map((entry) =>
        entry.id === id ? { ...entry, dataUrl } : entry,
      );
      const key = persistKeyOf($);
      const step = $.evolve({ pending });
      return key === null
        ? step
        : step.run(
            PersistDraft.make({
              key,
              draft: storedDraft(
                $.model.draft,
                $.model.attachments,
                $.model.previews,
                $.model.imageBytes,
                draftFiles({ reattach: $.model.reattach, pending }, $.model.draft),
              ),
            }),
          );
    },
    SavedDraft: ($, { unsaved, saved, warn }) => {
      const notSavedChanged = $.model.pending.some(
        (entry) => entry.notSaved !== unsaved.includes(entry.id),
      );
      const next =
        notSavedChanged || ($.model.saveRefused === true) !== !saved
          ? $.evolve({
              saveRefused: !saved,
              ...(notSavedChanged
                ? {
                    pending: (list: ComposerModel["pending"]) =>
                      list.map((entry) => ({ ...entry, notSaved: unsaved.includes(entry.id) })),
                  }
                : {}),
            })
          : $;
      if (!warn) return next === $ ? $.model : next;
      const m = messagesFor($.reads.i18n.locale);
      return next.send(
        Toast.Owner,
        Toast.add({
          id: "composer-draft-not-saved",
          variant: "error",
          title: m(msg("Draft not saved")),
          description: m(
            msg("Storage may be full. Copy your text before you reload or close T3 Code."),
          ),
          timeout: 0,
        }),
      );
    },
    PressedRetryAttachment: ($, { id }) => retryPending($, id),
    RemovedPendingAttachment: ($, { id }) => {
      const removed = $.model.pending.find((entry) => entry.id === id);
      const gone = new Set(removed?.replaces ?? []);
      const rewritten =
        gone.size === 0
          ? { text: $.model.draft, caret: $.model.cursor ?? $.model.draft.length }
          : replaceComposerContextReferencesWithCaret(
              $.model.draft,
              $.model.cursor ?? $.model.draft.length,
              (occurrence) => (gone.has(occurrence.contextId) ? "" : occurrence.source),
            );
      const text = rewritten.text;
      const revoke = [
        ...(removed?.previewUrl?.startsWith("blob:") === true
          ? [RevokePreview.make({ url: removed.previewUrl })]
          : []),
        ...(removed === undefined
          ? []
          : [ReleaseUpload.make({ id, environmentId: $.props.environmentId, uploaded: false })]),
        ...releaseParkedUpload($, id),
      ];
      return $.combine(
        ($) => (text === $.model.draft ? $.model : writeDraft($, text, rewritten.caret)),
        ($) => withoutParkedUpload($, id),
        // A held send stops waiting for a file removed while it uploaded.
        ($) =>
          flushPending(
            $,
            messagesFor($.reads.i18n.locale),
            $.model.pending.filter((entry) => entry.id !== id),
            removed?.status === "uploading"
              ? Math.max(0, $.model.uploading - 1)
              : $.model.uploading,
          ).run(...revoke),
        ($) => ($.model.previewing === id ? $.evolve({ previewing: null }) : $.model),
        ($) => (sendArmed($) ? submit($, false) : $.model),
        ($) => (sendArmed($) ? $.evolve({ sendAfterUpload: false }) : $.model),
      );
    },
    ChangedUploadLimit: ($, { oversized }) => changeUploadLimit($, oversized),
    // A file still uploading when the composer left uploads on, and its tile waits for it again;
    // an image the page no longer holds uploads again from its saved bytes, as apps/web's.
    TookBackQuestionUploads: ($, { ids, files }) => {
      const held = new Map(files.map((entry) => [entry.id, entry.file]));
      const live = $.model.questionAttachments.flatMap((entry) => {
        if (entry.reattach === undefined || !ids.includes(entry.id)) return [];
        const file =
          held.get(entry.id) ?? (entry.type === "image" ? fileFromDataUrl(entry.reattach) : null);
        return file === null || file === undefined ? [] : [{ id: entry.id, file }];
      });
      if (live.length === 0) return $.model;
      return $.evolve({
        questionAttachments: (list) =>
          list.map((entry) => {
            const taken = live.find(({ id }) => id === entry.id);
            if (taken === undefined) return entry;
            const { reattach: marker, ...rest } = entry;
            return {
              ...rest,
              ...(marker?.dataUrl === undefined ? {} : { dataUrl: marker.dataUrl }),
              file: taken.file,
              status: "uploading" as const,
              error: null,
            };
          }),
      }).run(...live.map(({ id, file }) => uploadFile($, file, { pendingId: id })));
    },
    // apps/web leaves an answer's files alone while the answer is sent.
    RemovedQuestionAttachment: ($, { id }) => {
      const entry = questionAttachment($, id);
      return entry === undefined || $.props.answeringQuestion === true
        ? $.model
        : updateQuestionAttachment($, id, () => null).run(
            ...revokeQuestionPreviews([entry]),
            ReleaseUpload.make({ id, environmentId: $.props.environmentId, uploaded: false }),
          );
    },
    PressedRetryQuestionAttachment: ($, { id }) => {
      const entry = questionAttachment($, id);
      return entry === undefined ||
        entry.status !== "failed" ||
        entry.reattach !== undefined ||
        $.model.limitHeld.includes(id) ||
        $.props.answeringQuestion === true
        ? $.model
        : updateQuestionAttachment($, id, (current) => ({
            ...current,
            status: "uploading",
            error: null,
          })).run(uploadFile($, entry.file, { pendingId: entry.id }));
    },
    PressedAttachmentImage: ($, { id }) => openImage($, id),
    StartedSnapShot: ($, { id }) =>
      $.model.snapShotLandings.some((landing) => landing.id === id)
        ? $.model
        : $.evolve({
            snapShotLandings: (list) => [
              ...list,
              { id, previewUrl: null, earlier: uploadingPendingIds($) },
            ],
          }),
    ReceivedSnapShot: ($, { id, file, previewUrl, source }) => {
      const landing = {
        id,
        previewUrl,
        ...(source ? { source } : {}),
        earlier:
          $.model.snapShotLandings.find((entry) => entry.id === id)?.earlier ??
          uploadingPendingIds($),
      };
      // Without animations no Started came, so the capture's landing begins here.
      return $.evolve({
        uploading: (n) => n + 1,
        uploadError: null,
        snapShotLandings: (list) =>
          list.some((entry) => entry.id === id)
            ? list.map((entry) => (entry.id === id ? landing : entry))
            : [...list, landing],
      }).run(
        uploadFile($, file, { snapShotId: id, ...(previewUrl === null ? {} : { previewUrl }) }),
      );
    },
    ExpiredSnapShotLanding: ($, { id }) =>
      $.model.snapShotLandings.some((landing) => landing.id === id && landing.previewUrl === null)
        ? endSnapShotLanding($, id)
        : $.model,
    FailedSnapShot: ($, { message, id }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({
        // Without an id the desktop dropped every capture still in flight.
        snapShotLandings: (list) =>
          list.filter((landing) => (id === null ? landing.previewUrl !== null : landing.id !== id)),
        uploadError: `${m(msg("Snapshot failed"))}: ${message || m(msg("Try the capture again."))}`,
      });
    },
    MovedUploadsMachine: ($, { environmentId }) => {
      if (environmentId !== $.props.environmentId) return $.model;
      const moved = uploadsOnOtherMachine($.model.attachments, environmentId);
      return moved.length === 0
        ? $.model
        : $.run(
            ReadMovedUploads.make({
              environmentId,
              attachmentIds: moved.map((attachment) => attachment.id),
            }),
          );
    },
    // apps/web's clearStaleFileUploadMetadata: an upload this machine already had comes back; a file
    // whose bytes the draft still has uploads again, its old upload kept for moving back; one it
    // lost waits to be attached again.
    ReadMovedUploads: ($, { environmentId, attachmentIds, held }) => {
      if (environmentId !== $.props.environmentId) return $.model;
      const requested = new Set(attachmentIds);
      const moved = uploadsOnOtherMachine($.model.attachments, environmentId).filter((attachment) =>
        requested.has(attachment.id),
      );
      if (moved.length === 0) return $.model;
      const files = new Map(held.map((entry) => [entry.attachmentId, entry.file]));
      const restored = new Map(
        moved.flatMap((attachment) => {
          const previous = $.model.parkedUploads[attachment.id];
          return previous?.environmentId === environmentId ? [[attachment.id, previous]] : [];
        }),
      );
      const restaged = moved.flatMap((attachment) => {
        if (restored.has(attachment.id)) return [];
        const file =
          files.get(attachment.id) ?? imageFileOf(attachment, $.model.imageBytes[attachment.id]);
        return file === null ? [] : [{ attachment, file, id: `moved-${attachment.id}` }];
      });
      const restagedIds = new Set(restaged.map((entry) => entry.attachment.id));
      const lost = moved.filter(
        (attachment) => !restored.has(attachment.id) && !restagedIds.has(attachment.id),
      );
      const gone = new Set([...restagedIds, ...lost.map((attachment) => attachment.id)]);
      // A restored upload takes back its chip; a lost file is attached again through its chip.
      const swapped = replaceComposerContextReferences($.model.draft, (occurrence) => {
        const attachment = moved.find(
          (candidate) => attachmentContextId(candidate) === occurrence.contextId,
        );
        const previous = attachment === undefined ? undefined : restored.get(attachment.id);
        return previous === undefined ? occurrence.source : attachmentReference(previous);
      });
      const linked = new Set(
        collectComposerContextReferences(swapped).map((reference) => reference.contextId),
      );
      const unlinked = lost.filter((attachment) => !linked.has(attachmentContextId(attachment)));
      const text =
        unlinked.length === 0
          ? swapped
          : insertAttachmentReferences(swapped, swapped.length, unlinked).text;
      const rename = <A>(map: Readonly<Record<string, A>>) =>
        Object.fromEntries(
          Object.entries(map).flatMap(([key, value]) => {
            if (gone.has(key)) return [];
            const previous = restored.get(key);
            return [[previous === undefined ? key : previous.id, value]];
          }),
        );
      const urls = moved.flatMap((attachment) =>
        gone.has(attachment.id)
          ? [$.model.previews[attachment.id], $.model.fullImages[attachment.id]].filter(
              (url) => url !== undefined,
            )
          : [],
      );
      const restagedBytes = restaged.map(
        (entry) => $.model.imageBytes[entry.attachment.id] ?? null,
      );
      const parkedUploads = {
        ...Object.fromEntries(
          Object.entries($.model.parkedUploads).filter(
            ([key]) => !restored.has(key) && !gone.has(key),
          ),
        ),
        ...Object.fromEntries(restaged.map((entry) => [entry.id, entry.attachment])),
      };
      return $.combine(
        ($) =>
          (text === $.model.draft ? $ : writeDraft($, text, $.model.cursor, { persist: false }))
            .evolve({
              attachments: (current) =>
                current.flatMap((attachment) =>
                  gone.has(attachment.id) ? [] : [restored.get(attachment.id) ?? attachment],
                ),
              previews: rename,
              fullImages: rename,
              imageKeys: rename,
              imageBytes: rename,
              screenshots: rename,
              parkedUploads,
              reattach: (current) => [
                ...current,
                ...lost.map((attachment) => ({
                  id: attachment.id,
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                  sizeBytes: attachment.sizeBytes,
                  replaces: [attachmentContextId(attachment)],
                })),
              ],
            })
            .run(
              // apps/web drops the hold on an upload it moved off without deleting it.
              ForgetUploads.make({
                attachmentIds: [...restored.keys(), ...lost.map((attachment) => attachment.id)],
              }),
              ...urls.map((url) => RevokePreview.make({ url })),
            ),
        ($) => {
          if (restaged.length === 0) return $.model;
          const { fields, uploads } = intake(
            $,
            messagesFor($.reads.i18n.locale),
            restaged.map((entry) => entry.file),
            {
              replaces: restaged.map((entry) => [attachmentContextId(entry.attachment)]),
              ids: restaged.map((entry) => entry.id),
              dataUrls: restagedBytes,
            },
          );
          return $.evolve(fields).run(...uploads);
        },
        ($) => {
          const persist = persistAttachments($, $.model.attachments);
          return persist === null ? $.model : $.run(persist);
        },
      );
    },
    RemovedAttachment: ($, { id }) => {
      const removed = $.model.attachments.find((a) => a.id === id);
      const attachments = $.model.attachments.filter((a) => a.id !== id);
      const rewritten = removed
        ? removeAttachmentReferenceWithCaret(
            $.model.draft,
            $.model.cursor ?? $.model.draft.length,
            removed,
          )
        : { text: $.model.draft, caret: $.model.cursor ?? $.model.draft.length };
      const text = rewritten.text;
      const preview = $.model.previews[id];
      const full = $.model.fullImages[id];
      const commands: Array<DraftCommand> = removed
        ? [
            ReleaseUpload.make({ id, environmentId: $.props.environmentId, uploaded: true }),
            ...releaseParkedUpload($, id),
          ]
        : [];
      if (preview) commands.push(RevokePreview.make({ url: preview }));
      if (full) commands.push(RevokePreview.make({ url: full }));
      const persist = persistAttachments($, attachments, text);
      if (persist) commands.push(persist);
      const step = text === $.model.draft ? $ : writeDraft($, text, rewritten.caret);
      const without = <A>(map: Readonly<Record<string, A>>) =>
        Object.fromEntries(Object.entries(map).filter(([key]) => key !== id));
      return step
        .evolve({
          attachments,
          previews: without,
          fullImages: without,
          screenshots: without,
          imageKeys: without,
          imageBytes: without,
          parkedUploads: without,
          previewing: (current) => (current === id ? null : current),
        })
        .run(...commands);
    },
    // apps/web's saveComposerImageEdit: the drawn image takes the old one's place, chip and all,
    // and uploads again; the old upload is stale.
    SavedImageDrawing: ($, { key, file }) => {
      const image = $.model.attachments.find(
        (attachment) => attachment.id === key && attachment.type === "image",
      );
      if (image === undefined) return $.model;
      const preview = $.model.previews[key];
      const without = <A>(map: Readonly<Record<string, A>>) =>
        Object.fromEntries(Object.entries(map).filter(([id]) => id !== key));
      return $.combine(
        ($) =>
          $.evolve({
            attachments: (current) => current.filter((attachment) => attachment.id !== key),
            previews: without,
            imageKeys: without,
          }).run(...(preview === undefined ? [] : [RevokePreview.make({ url: preview })])),
        ($) => {
          const { fields, uploads } = intake($, messagesFor($.reads.i18n.locale), [file], {
            replaces: [[attachmentContextId(image)]],
          });
          return $.evolve(fields).run(...uploads);
        },
      );
    },
    RemovedReplacedAttachment: ($, { id }) => {
      const replacing = $.model.replacing;
      const removed = replacing?.existing?.find((attachment) => attachment.id === id);
      if (replacing === null || replacing.existing === null || removed === undefined) {
        return $.model;
      }
      const rewritten = removeAttachmentReferenceWithCaret(
        $.model.draft,
        $.model.cursor ?? $.model.draft.length,
        removed,
      );
      const text = rewritten.text;
      const step = text === $.model.draft ? $ : writeDraft($, text, rewritten.caret);
      return step.evolve({
        replacing: {
          ...replacing,
          existing: replacing.existing.filter((attachment) => attachment.id !== id),
        },
        previewing: (current) => (current === id ? null : current),
      });
    },
    PressedAttachmentFile: ($, { id }) => openAttachment($, id),
    PressedContextDetails: ($, { contextId, anchorId }) =>
      $.evolve({ contextDetails: { contextId, anchorId } }),
    ClosedContextDetails: ($) => $.evolve({ contextDetails: null }),
    PressedCodeLanguage: ($, { anchorId, language }) =>
      $.evolve({ codeLanguagePicker: { anchorId, language, query: "" } }),
    UpdatedCodeLanguageQuery: ($, { query }) =>
      $.model.codeLanguagePicker == null
        ? $
        : $.evolve({ codeLanguagePicker: { ...$.model.codeLanguagePicker, query } }),
    PickedCodeLanguage: ($, { language }) => {
      const picker = $.model.codeLanguagePicker;
      if (picker == null) return $;
      // apps/web's picker changes nothing when the block's language is picked again.
      const current = codeLanguageEntry(picker.language)?.id ?? picker.language;
      return $.evolve({
        codeLanguagePicker: null,
        ...(language === current
          ? {}
          : {
              codeLanguageChange: {
                seq: ($.model.codeLanguageChange?.seq ?? 0) + 1,
                anchorId: picker.anchorId,
                language,
              },
            }),
      });
    },
    ClosedCodeLanguagePicker: ($) => $.evolve({ codeLanguagePicker: null }),
    PressedPullRequestChip: ($, { url }) =>
      $.evolve({ pullRequestCard: null }).emit(ComposerEvents.RequestedOpenChangeRequest({ url })),
    HoveredPullRequestChip: ($, { contextId, anchorId }) =>
      $.evolve({ pullRequestCard: { contextId, anchorId, overChip: true, overCard: false } }),
    LeftPullRequestChip: ($) =>
      $.model.pullRequestCard === null
        ? $
        : $.evolve({
            pullRequestCard: (card) => (card === null ? null : { ...card, overChip: false }),
          }).run(WaitBeforePullRequestCardClose.make({})),
    EnteredPullRequestCard: ($) =>
      $.evolve({ pullRequestCard: (card) => (card === null ? null : { ...card, overCard: true }) }),
    LeftPullRequestCard: ($) =>
      $.evolve({
        pullRequestCard: (card) => (card === null ? null : { ...card, overCard: false }),
      }).run(WaitBeforePullRequestCardClose.make({})),
    ElapsedPullRequestCardClose: ($) =>
      $.model.pullRequestCard === null ||
      $.model.pullRequestCard.overChip ||
      $.model.pullRequestCard.overCard
        ? $
        : $.evolve({ pullRequestCard: null }),
    ClosedPullRequestCard: ($) => $.evolve({ pullRequestCard: null }),
    HoveredThreadChip: ($, { contextId, anchorId }) =>
      $.evolve({ threadCard: { contextId, anchorId } }),
    LeftThreadChip: ($) => $.evolve({ threadCard: null }),
    FailedVoicePreview: ($, { id }) =>
      $.model.unavailablePreviews?.includes(id) === true
        ? $.model
        : $.evolve({ unavailablePreviews: (ids) => [...(ids ?? []), id] }),
    RequestedVoiceChipSource: ($, { contextId }) => {
      const attachment = [...$.model.attachments, ...($.model.replacing?.existing ?? [])].find(
        (candidate) => attachmentContextId(candidate) === contextId,
      );
      return attachment === undefined || $.model.previews[attachment.id] !== undefined
        ? $.model
        : $.run(
            PlayUploadedVideo.make({
              attachmentId: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              open: false,
            }),
          );
    },
    PressedAttachmentChip: ($, { contextId }) => {
      // A rewound message's file, still uploading or failed, opens from its staged copy.
      const staged = $.model.pending.find((entry) => entry.replaces.includes(contextId));
      if (staged !== undefined) {
        // apps/web's FileContextChip: a failed file's name carries the retry.
        if (staged.type !== "image" && staged.status === "failed")
          return retryPending($, staged.id);
        if (staged.type !== "image") return openAttachment($, staged.id);
        return staged.previewUrl === null
          ? $.run(MakeLocalPreview.make({ id: staged.id, file: staged.file, open: true }))
          : $.run(
              ShowComposerLightbox.make({
                items: [
                  { src: staged.previewUrl, name: staged.file.name, kind: "image", remote: false },
                ],
                index: 0,
              }),
            );
      }
      const attachment = [...$.model.attachments, ...($.model.replacing?.existing ?? [])].find(
        (candidate) => attachmentContextId(candidate) === contextId,
      );
      if (attachment === undefined) return $.model;
      return attachment.type === "image"
        ? openImage($, attachment.id)
        : openAttachment($, attachment.id);
    },
    ReceivedLocalPreview: ($, { id, url, open }) => {
      const pending = $.model.pending.some((entry) => entry.id === id);
      const step = pending
        ? $.evolve({
            pending: (list) =>
              list.map((entry) => (entry.id === id ? { ...entry, previewUrl: url } : entry)),
          })
        : $.evolve({
            previews: (map) => ({ ...map, [id]: url }),
            unavailablePreviews: (ids) => ids?.filter((candidate) => candidate !== id),
          });
      if (!open) return step;
      const entry = $.model.pending.find((candidate) => candidate.id === id);
      const name = entry?.file.name ?? $.model.attachments.find((a) => a.id === id)?.name ?? "";
      const mimeType =
        entry?.file.type ?? $.model.attachments.find((a) => a.id === id)?.mimeType ?? "";
      // A staged image's chip expands it, as apps/web's; a video plays; other files preview.
      const kind =
        entry?.type === "image"
          ? "image"
          : videoMimeType({ name, mimeType }) !== null
            ? "video"
            : null;
      return kind !== null
        ? step.run(
            ShowComposerLightbox.make({
              items: [{ src: url, name, kind, remote: false }],
              index: 0,
            }),
          )
        : step.evolve({ previewing: id });
    },
    ClosedAttachmentPreview: ($) => $.evolve({ previewing: null }),
    ToggledAttachMenu: ($, { open, refocus }) => {
      if (open) return frozenForVoiceSend($.model) ? $.model : $.evolve({ panel: "attach" });
      if (refocus) {
        return $.model.panel === "attach"
          ? $.evolve({ panel: "none" }).run(focusPrompt())
          : $.run(focusPrompt());
      }
      return $.model.panel === "attach" ? $.evolve({ panel: "none" }) : $.model;
    },
    PressedPickFolder: ($) =>
      $.evolve({ panel: "none" }).run(
        PickComposerFolder.make({ environmentId: $.props.environmentId, cwd: $.props.cwd }),
      ),
    ReceivedFolderPickable: ($, { pickable }) =>
      pickable === $.model.folderPickable ? $.model : $.evolve({ folderPickable: pickable }),
    FailedFolderPicker: ($) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "composer-folder-picker",
          variant: "error",
          title: m(msg("Couldn't open the folder picker")),
        }),
      );
    },
    DroppedThreads: ($, { threads }) =>
      $.evolve({ dragActive: false }).run(
        ResolveDroppedThreads.make({ environmentId: $.props.environmentId, threads: [...threads] }),
      ),
    ResolvedDroppedThreads: ($, { mentions, imports }) => {
      const m = messagesFor($.reads.i18n.locale);
      const question = openQuestion($.model, $.props);
      if (question !== null && mentions.length > 0) {
        return dropThreadsIntoAnswer($, m, question, mentions);
      }
      const current = $.model.draft;
      const added = mentions
        .map((mention) => threadReference($.props.environmentId, mention))
        .join("");
      const next =
        added.length === 0
          ? current
          : current.trim().length === 0
            ? added
            : `${current.replace(/\s+$/, "")} ${added}`;
      const toastIds = imports.map(() => `composer-thread-import-${(droppedThreadSeq += 1)}`);
      const step = (next === current ? $ : writeDraft($, next, next.length))
        .evolve({
          threadMentions: (list) =>
            mentions.reduce((acc, mention) => withMention(mention)(acc), list),
        })
        .run(
          ...imports.map((thread, index) =>
            ImportDroppedThread.make({ thread, toastId: toastIds[index]! }),
          ),
        );
      const [first, ...rest] = toastIds;
      if (first === undefined) return step;
      const loading = (id: string) =>
        Toast.add({ id, variant: "loading", title: m(msg("Loading thread context…")) });
      let shown = step.send(Toast.Owner, loading(first));
      for (const id of rest) shown = shown.send(Toast.Owner, loading(id));
      return shown;
    },
    ImportedDroppedThread: ($, { toastId, file, failure }) => {
      const m = messagesFor($.reads.i18n.locale);
      const { fields, uploads } = intake($, m, file === null ? [] : [file]);
      const step = $.evolve(fields).run(...uploads);
      const reported =
        failure === null
          ? step
          : step.send(
              Toast.Owner,
              Toast.add({
                id: "composer-thread-drop",
                variant: "error",
                title: m(msg("Unable to read the dropped thread")),
                description:
                  failure === "too-large"
                    ? m(msg("This thread exceeds the attachment size limit. Try a shorter thread."))
                    : m(
                        msg(
                          "Check that its environment is connected and up to date, then try again.",
                        ),
                      ),
              }),
            );
      return reported.send(Toast.Owner, Toast.close(toastId));
    },
    EnteredDropZone: ($) => $.evolve({ dragActive: true }),
    LeftDropZone: ($) => $.evolve({ dragActive: false }),
    SucceededSearchFiles: ($, { query, entries }) =>
      query === $.model.fileQuery ? settleSearch($, $.queries, { fileResults: entries }) : $.model,
    SucceededSearchThreads: ($, { query, threads, projects }) =>
      query === $.model.threadQuery
        ? settleSearch($, $.queries, { threadResults: threads, projectResults: projects })
        : $.model,
    ToggledModelPicker: ($) => toggleModelPicker($),
    UpdatedModelQuery: ($, { query }) => $.evolve({ modelQuery: query, modelIndex: 0 }),
    PressedModelSearchRailKey: ($) => $.run(HtmlCommand.focus(ModelPickerRailRef, silent)),
    // The picker stays open on the new model, whose levels the column shows once it lands.
    PressedModelSearchEffortKey: ($, { provider, model }) =>
      provider === undefined || model === undefined
        ? $.run(HtmlCommand.focus(EffortTabStopRef, silent))
        : $.evolve({ modelQuery: "", modelIndex: -1 })
            .run(StickyModel.save({ provider, model }), HtmlCommand.focus(EffortTabStopRef, silent))
            .emit(ComposerEvents.SelectedModel({ provider, model })),
    SelectedPickerProvider: ($, { provider }) =>
      $.evolve({ pickerProvider: provider, modelQuery: "", modelIndex: -1 }),
    MovedModelHighlight: ($, { delta }) =>
      $.evolve({
        modelIndex: (index) =>
          index < 0 && $.model.modelQuery === ""
            ? Math.max(0, currentModelIndex($))
            : Math.max(0, index + delta),
      }),
    HoveredModelRow: ($, { index }) =>
      index === $.model.modelIndex ? $.model : $.evolve({ modelIndex: index }),
    ToggledFavorite: ($, { provider, model }) => $.run(ToggleFavorite.make({ provider, model })),
    ToggledPickerPermissions: ($, { open }) => {
      const step = $.evolve({ pickerPermissionsOpen: open });
      const mode = effectiveRuntimeMode($.model, $.props);
      // apps/web's Permissions menu: the checked mode takes focus once the menu has placed its own.
      return open && mode !== null
        ? step.run(HtmlCommand.focus(PermissionModeRef.at(mode), silent, { preventScroll: true }))
        : step;
    },
    ReceivedDefaultRuntimeMode: ($, { runtimeMode }) =>
      $.evolve({ defaultRuntimeMode: runtimeMode }),
    ToggledSubProviderSection: ($, { key }) =>
      $.evolve({
        expandedSubProviders: (list) =>
          list.includes(key) ? list.filter((entry) => entry !== key) : [...list, key],
      }),
    ToggledLegacyModels: ($, { provider }) =>
      $.evolve({
        expandedLegacy: (list) =>
          list.includes(provider) ? list.filter((id) => id !== provider) : [...list, provider],
      }),
    ToggledModelSelection: ($, { provider, model }) =>
      $.emit(ComposerEvents.ToggledModelSelection({ provider, model })),
    PickedModel: ($, { provider, model }) =>
      lockedOut({ provider }, $.props.lockedProviderInstance)
        ? $.model
        : pickModel($, provider, model),
    SelectedModelOption: ($, { id, value }) => selectModelOption($, id, value),
    PressedHistoryKey: ($, { direction }) => {
      const history = $.props.promptHistory ?? [];
      const index = $.model.historyIndex;
      if (direction === "forward") {
        if (index === null) return $.evolve({ historyLoading: null });
        if (index + 1 >= history.length) return writeDraft($, "", 0).evolve({ threadMentions: [] });
        return recallPrompt($, index + 1);
      }
      if ($.model.historyLoading !== null) return $.model;
      const next = index === null ? history.length - 1 : index - 1;
      return next >= 0 ? recallPrompt($, next) : loadEarlierPrompts($, history.length);
    },
    ReceivedEarlierPrompts: ($) => {
      const pending = $.model.historyLoading;
      if (pending === null) return $.model;
      // Older prompts arrive before the ones already recalled past.
      const next = ($.props.promptHistory ?? []).length - pending.recalled - 1;
      // One page per press: a page with no typed prompt leaves the next press to load the one before it.
      return next >= 0 ? recallPrompt($, next) : $.evolve({ historyLoading: null });
    },
    // Leaving the prompt, such as for another thread, saves what the autosave was waiting on.
    LeftPrompt: ($) => {
      const save = pendingDraftSave($);
      const left = $.model.promptFocused ? $.evolve({ promptFocused: false }) : $;
      const stopped = $.model.typingEdits > 0 ? left.evolve(typingStopped($.model)) : left;
      return save === null && $.model.historyLoading === null
        ? stopped
        : stopped
            .evolve({ historyLoading: null, unsavedEdits: 0 })
            .run(...(save === null ? [] : [save]));
    },
    FocusedPrompt: ($) => ($.model.promptFocused ? $.model : $.evolve({ promptFocused: true })),
    FocusedComposer: ($) =>
      $.model.composerFocused ? $.model : $.evolve({ composerFocused: true }),
    BlurredComposer: ($) =>
      $.model.composerFocused ? $.evolve({ composerFocused: false }) : $.model,
    ChangedMobileViewport: ($, { mobile }) =>
      $.model.mobileViewport === mobile ? $.model : $.evolve({ mobileViewport: mobile }),
    ChangedPrimaryPointer: ($, { coarse }) => {
      const softwareKeyboard = coarse && !isElectron;
      return $.model.softwareKeyboard === softwareKeyboard && $.model.coarsePointer === coarse
        ? $.model
        : $.evolve({ softwareKeyboard, coarsePointer: coarse });
    },
    PressedRestingPrompt: ($) => $.evolve({ composerFocused: true }).run(focusPrompt()),
    ArrivedQuestion: ($, { requestId, stored, files }) => {
      // apps/web's onThreadRequestsResolved: answered questions' files go with them.
      const resolved = $.model.questionAttachments.filter((entry) => entry.requestId !== requestId);
      const held = new Set(
        $.model.questionAttachments.flatMap((entry) =>
          entry.uploaded === null ? [] : [entry.uploaded.id],
        ),
      );
      const present = new Set($.model.questionAttachments.map((entry) => entry.id));
      const restored = (files ?? []).filter((file) =>
        "marker" in file ? !present.has(file.marker.id) : !held.has(file.uploaded.id),
      );
      const m = messagesFor($.reads.i18n.locale);
      const markers = restored.flatMap((file) => ("marker" in file ? [file.marker.id] : []));
      const seeded =
        stored !== undefined && $.model.questionDraft?.requestId !== requestId
          ? $.evolve({ questionDraft: stored })
          : $;
      const ended = $.model.questionImports.some(
        (entry) => entry.live && entry.requestId !== requestId,
      )
        ? seeded.evolve({
            questionImports: (list) =>
              list.map((entry) =>
                entry.requestId === requestId ? entry : { ...entry, live: false },
              ),
          })
        : seeded;
      const step =
        resolved.length === 0 && restored.length === 0
          ? ended
          : ended
              .evolve({
                questionAttachments: (list) => [
                  ...list.filter((entry) => entry.requestId === requestId),
                  ...restored.map((file) =>
                    "marker" in file
                      ? reattachQuestionFile(requestId, file.questionId, file.marker, m)
                      : restoredQuestionFile(requestId, file),
                  ),
                ],
              })
              .run(
                ...revokeQuestionPreviews(resolved),
                ...(markers.length === 0 ? [] : [TakeBackQuestionUploads.make({ ids: markers })]),
              );
      return $.model.typingEdits > 0
        ? step.evolve({ heldQuestion: requestId })
        : step.evolve({ shownQuestion: requestId, heldQuestion: null });
    },
    ElapsedTypingIdle: ($) => $.evolve(typingStopped($.model)),
    CancelledHeldSend: ($) => $.evolve({ sendAfterUpload: false }),
    PressedUseDefaultModel: ($) => {
      const fallback = $.props.modelFallback;
      return fallback == null
        ? $.model
        : pickModel($, fallback.defaultProvider, fallback.defaultModel);
    },
    DismissedModelFallback: ($, { key }) =>
      $.evolve({ dismissedFallback: key }).run(
        fallbackNoticeDismissal($.props.environmentId).save(key),
      ),
    OpenedUsageLimits: ($, { nowMs }) => {
      const key = usageLimitsKey($.props);
      return $.evolve({
        usageLimits: {
          key,
          nowMs,
          running: $.props.isRunning,
          revealed: [],
          canRedeem: false,
          confirmingCredit: null,
          creditStatus: null,
          redeemingCredit: null,
        },
      }).run(ReadUsageLimitsGrant.make({ key }));
    },
    ResolvedUsageLimitsGrant: ($, { key, canRedeem }) => {
      const panel = $.model.usageLimits;
      return panel === null || panel.key !== key || panel.canRedeem === canRedeem
        ? $.model
        : $.evolve({ usageLimits: { ...panel, canRedeem } });
    },
    PressedUseCredit: ($, { account, choice }) => {
      const panel = $.model.usageLimits;
      return panel === null || !panel.canRedeem
        ? $.model
        : $.evolve({ usageLimits: { ...panel, confirmingCredit: { account, choice } } });
    },
    ClosedCreditDialog: ($) => {
      const panel = $.model.usageLimits;
      return panel === null
        ? $.model
        : $.evolve({ usageLimits: { ...panel, confirmingCredit: null } });
    },
    PressedConfirmCredit: ($) => {
      const panel = $.model.usageLimits;
      const confirming = panel?.confirmingCredit ?? null;
      return panel === null || confirming === null
        ? $.model
        : $.evolve({
            usageLimits: {
              ...panel,
              confirmingCredit: null,
              creditStatus: null,
              redeemingCredit: { account: confirming.account, key: confirming.choice.key },
            },
          }).run(
            RedeemResetCredit.make({
              account: confirming.account,
              input: confirming.choice.input,
              locale: $.reads.i18n.locale,
            }),
          );
    },
    CompletedRedeemCredit: ($, { account, status }) => {
      const panel = $.model.usageLimits;
      return panel === null
        ? $.model
        : $.evolve({ usageLimits: { ...panel, creditStatus: { account, text: status } } });
    },
    DismissedUsageLimits: ($) => $.evolve({ usageLimits: null }),
    ChangedUsageLimitsScope: ($, { key, running }) => {
      const panel = $.model.usageLimits;
      if (panel === null) return $.model;
      // apps/web keys the panel to the run, so a new turn closes it; the end of one does not.
      return key !== panel.key || (running && !panel.running)
        ? $.evolve({ usageLimits: null })
        : $.evolve({ usageLimits: { ...panel, running } });
    },
    ToggledUsageLimitsAccount: ($, { account }) => {
      const panel = $.model.usageLimits;
      return panel === null
        ? $.model
        : $.evolve({
            usageLimits: {
              ...panel,
              revealed: panel.revealed.includes(account)
                ? panel.revealed.filter((entry) => entry !== account)
                : [...panel.revealed, account],
            },
          });
    },
    PressedRestoreBranch: ($) => $.emit(ComposerEvents.RequestedRestoreBranch()),
    DismissedBranchMismatch: ($, { key }) =>
      $.emit(ComposerEvents.DismissedBranchMismatch({ key })),
    PressedHandoffAction: ($, { action }) => $.emit(ComposerEvents.RequestedHandoff({ action })),
    DismissedHandoff: ($, { handoffId }) => $.emit(ComposerEvents.DismissedHandoff({ handoffId })),
    ChangedPermissionsFit: ($, { overflow, compact }) =>
      $.evolve({ permissionsOverflow: overflow, permissionsCompact: compact }),
    ToggledRuntimeMenu: ($) =>
      $.props.runtimeMode === undefined || frozenForVoiceSend($.model)
        ? $.model
        : $.evolve({ panel: $.model.panel === "runtime" ? "none" : "runtime" }),
    PickedRuntimeMode: ($, { runtimeMode }) => {
      const step = $.evolve({ runtimeModeOverride: runtimeMode, panel: "none" }).emit(
        ComposerEvents.SelectedRuntimeMode({ runtimeMode }),
      );
      // apps/web keeps a thread's pick in its draft; the next send saves it to the thread.
      const key = $.props.threadId === undefined ? null : storageKeyOf($.props);
      return key === null ? step : step.run(SaveRuntimeModePick.make({ key, runtimeMode }));
    },
    // apps/web's restoreComposerDraft: the failed message comes back after anything typed since.
    FailedSend: ($, failure) =>
      failure.answer === undefined
        ? restoreFailedSend($, failure)
        : $.evolve({ uploadError: failure.message }),
    ReceivedHeldSendFailures: ($) => takeBackHeldSends($, $.reads.heldFailures),
    RestoredHeldUploads: ($, { files }) => {
      if (files.length === 0) return $.model;
      const { fields, uploads } = intake(
        $,
        messagesFor($.reads.i18n.locale),
        files.map((entry) => entry.file),
        {
          draft: $.model.draft,
          replaces: files.map((entry) => entry.replaces),
          ids: files.map((entry) => entry.id),
        },
      );
      // The send's failure stays on screen beside its files, unless they bring their own.
      return $.evolve({ ...fields, uploadError: fields.uploadError ?? $.model.uploadError }).run(
        ...uploads,
      );
    },
    SucceededStartSideChat: ($, { threadId, answer }) => {
      const started = ComposerEvents.StartedSideChat({ threadId });
      // apps/web clears the answer that started it, unless it changed meanwhile.
      const question = answer === undefined ? null : openQuestion($.model, $.props);
      return question === null ||
        question.pending.requestId !== answer?.requestId ||
        question.question.id !== answer.questionId ||
        question.customAnswer !== answer.text
        ? $.emit(started)
        : withdrawRestoredAnswer($, question, "", 0).emit(started);
    },
    UnconfirmedSideChat: ($, { attempt, warning, answer, ...draft }) => {
      const ask = AskForgetSideChatAttempt.make({ attempt, warning, locale: $.reads.i18n.locale });
      return answer === undefined
        ? restoreFailedSend($, { message: "", ...draft })
            .evolve({ uploadError: null })
            .run(ask)
        : $.run(ask);
    },
    CancelledFreshSession: ($) =>
      $.evolve({ freshSession: false }).emit(ComposerEvents.ChangedFreshSession({ armed: false })),
    ToggledKeepFullHistory: ($) => $.evolve({ keepFullHistory: (keep) => !keep }),
    ReceivedPromptSuggestion: ($, { text }) => $.evolve({ suggestion: text }),
    DismissedPromptSuggestion: ($) => {
      const text = $.model.suggestion;
      if (text === null) return $.model;
      const key = promptSuggestionKey($.props.environmentId, $.props.threadId, text);
      return $.reads.dismissedPromptSuggestions.includes(key)
        ? $.model
        : $.run(DismissedPromptSuggestions.set([...$.reads.dismissedPromptSuggestions, key]));
    },
    AcceptedPromptSuggestion: ($) => {
      const text = $.model.suggestion;
      return text === null || $.model.draft.length > 0 ? $.model : editPrompt($, text, text.length);
    },
    ToggledStash: ($) =>
      $.evolve({ panel: $.model.panel === "stash" ? "none" : "stash", stashHighlight: null }),
    HighlightedStash: ($, { id }) => $.evolve({ stashHighlight: id }),
    MovedStashHighlight: ($, { delta }) => {
      const entries = $.model.stash;
      if (entries.length === 0) return $.model;
      const current = entries.findIndex((entry) => entry.id === highlightedStash($.model)?.id);
      const from = current >= 0 ? current : delta > 0 ? -1 : 0;
      const next = entries[(from + delta + entries.length) % entries.length];
      return next === undefined
        ? $.model
        : $.evolve({ stashHighlight: next.id }).run(
            HtmlCommand.scrollIntoView(StashEntryRef.at(next.id), () => Component.noop, {
              block: "nearest",
            }),
          );
    },
    RepeatedStashKey: ($) => $.model,
    HeldCitationCommentKey: ($) => $.model,
    PressedStashShortcut: ($) => stashDraft($),
    PressedStashShortcutBehindModal: ($) => $.model,
    RestoredStash: ($, { id, mentionsReadable }) => {
      const entry = $.model.stash.find((e) => e.id === id);
      if (!entry) return $.model;
      if (
        entry.secretEnvironmentId !== undefined &&
        entry.secretEnvironmentId !== $.props.environmentId
      ) {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "composer-stash-secret-environment",
            variant: "error",
            title: m(msg("Stashed files belong to another environment")),
            description: m(msg("Restore this prompt in the environment that received its files.")),
          }),
        );
      }
      // apps/web: restoring drops a thread this machine cannot read, so a stash naming another
      // machine's threads restores only where those threads can be read.
      const foreign = [
        ...new Set(
          (entry.context?.threadMentions ?? []).flatMap((mention) =>
            mention.environmentId !== undefined && mention.environmentId !== $.props.environmentId
              ? [mention.environmentId]
              : [],
          ),
        ),
      ];
      if (foreign.length > 0 && mentionsReadable === undefined) {
        return $.run(
          CheckStashThreadMentions.make({
            id,
            environmentId: $.props.environmentId,
            environments: foreign,
          }),
        );
      }
      if (mentionsReadable === false) {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "composer-stash-thread-mentions",
            variant: "error",
            title: m(msg("Stashed thread mentions belong to another environment")),
            description: m(
              msg("Restore this prompt in an environment that can read those threads."),
            ),
          }),
        );
      }
      const commands: Array<DraftCommand> = [];
      if ($.model.draft.trim().length > 0 || $.model.attachments.length > 0) {
        const context = draftContextOf($.model);
        commands.push(
          SaveStash.make({
            draft: storedDraft(
              $.model.draft,
              $.model.attachments,
              $.model.previews,
              $.model.imageBytes,
              draftFiles($.model, $.model.draft),
            ),
            ...(context === null ? {} : { context }),
            ...(pastedSecretReferenceFiles($.model.draft).length > 0
              ? { secretEnvironmentId: $.props.environmentId }
              : {}),
          }),
        );
      }
      const previews = entry.previews ?? {};
      const imageBytes = entry.imageBytes ?? {};
      const files = entry.files ?? [];
      return $.combine(
        ($) =>
          writeDraft($, entry.text, entry.text.length, {
            placeCaret: true,
            stored: { attachments: entry.attachments, previews, imageBytes, files },
          })
            .evolve({
              attachments: entry.attachments,
              previews,
              imageBytes,
              reattach: files,
              annotations: entry.context?.annotations ?? [],
              threadMentions: entry.context?.threadMentions ?? [],
              replyTo: entry.context?.replyTo ?? null,
              screenshots: {},
              imageKeys: {},
              panel: "none",
              holdingRestoreKey: true,
            })
            .run(...commands, RemoveStash.make({ id })),
        ($) =>
          restageSavedImages(
            $,
            lazyMessages(() => $.reads.i18n.locale),
          ),
      );
    },
    RepeatedRestoreKey: ($) => $.model,
    RepeatedQueueKey: ($) => $.model,
    ReleasedRestoreKey: ($) => $.evolve({ holdingRestoreKey: false }),
    BlurredWindow: ($, { at }) => {
      const press = $.model.voicePress;
      const finishes = press !== null && releaseFinishesVoice($, press.at, at);
      return $.combine(
        ($) => $.evolve({ holdingRestoreKey: false, alternateHeld: false, voicePress: null }),
        ($) => (finishes ? toggleVoice($) : $.model),
      );
    },
    DeletedStash: ($, { id }) => {
      // apps/web: the row after the deleted one takes the highlight, else the one before it.
      const index = $.model.stash.findIndex((entry) => entry.id === id);
      const neighbor = $.model.stash[index + 1] ?? $.model.stash[index - 1];
      const step = $.evolve({ stashHighlight: neighbor?.id ?? null }).run(RemoveStash.make({ id }));
      // apps/web's deleteStashEntry: removing the last entry closes the drawer.
      return $.model.panel === "stash" && $.model.stash.every((entry) => entry.id === id)
        ? step.evolve({ panel: "none", stashHighlight: null })
        : step;
    },
    // apps/web: a stash emptied from another composer or thread closes here too.
    StoredStash: ($, { entries }) =>
      $.evolve({
        stash: entries,
        ...(entries.length === 0 && $.model.panel === "stash" ? { panel: "none" as const } : {}),
      }),
    PressedVoice: ($) =>
      $.model.voice === "idle" &&
      ((questionBlocksVoice($) && $.model.voiceDisconnected === null) || $.model.voiceBusyElsewhere)
        ? $.model
        : toggleVoice($),
    ReachedVoiceMic: ($) => $.run(PrewarmDictation.make({})),
    PressedCommentVoice: ($) =>
      $.model.voice === "idle"
        ? $.model.voiceBusyElsewhere
          ? $.model
          : $.model.voiceDisconnected !== null
            ? explainVoiceDisconnected($, $.model.voiceDisconnected)
            : startVoice($).evolve({
                voiceTarget: "comment",
                voiceQuestion: null,
                voiceDraftHadText: ($.model.citationComment?.draft.trim().length ?? 0) > 0,
              })
        : toggleVoice($),
    PressedFinishVoice: ($) => toggleVoice($),
    CancelledVoice: ($) => cancelVoice($),
    ChangedVoiceRawChoice: ($, { choice }) =>
      $.model.voiceRawChoice === choice ? $.model : $.evolve({ voiceRawChoice: choice }),
    // The recording belongs to the thread's draft, so a question opened meanwhile does not take it.
    SucceededRawVoice: ($, { file }) => {
      if ($.model.voice !== "transcribing" || !$.model.voiceRaw) return $.model;
      const { fields, uploads } = intake($, messagesFor($.reads.i18n.locale), [file]);
      // The recording's upload holds the waiting send until it lands, as any attachment's does.
      return $.combine(
        ($) => $.evolve({ ...fields, ...VOICE_IDLE }).run(...uploads),
        sendHeldForVoice($.model.voiceSend),
      );
    },
    StartedVoice: ($) =>
      $.model.voice !== "starting"
        ? $.run(CancelVoice.make({ key: null }))
        : $.model.voiceStopQueued
          ? finishVoice($)
          : $.evolve({ voice: "recording", voiceNoDestination: false }),
    NeededVoiceModel: ($, { modelId, benchmarkTier, clientHost }) =>
      $.evolve({
        ...VOICE_IDLE,
        voiceSetup: {
          ...NEW_VOICE_SETUP,
          open: !clientHost,
          inline: clientHost,
          modelId,
          benchmarkTier,
        },
      }).run(LoadVoiceSetup.make({ modelId, benchmarkTier })),
    NeededVoiceDestination: ($) =>
      $.model.voice === "starting"
        ? $.evolve({ ...VOICE_IDLE, voiceNoDestination: true }).run(
            OpenVoiceDestinationSettings.make({}),
          )
        : $.model,
    FoundVoiceOff: ($) => $.evolve(VOICE_IDLE),
    // Silence kept no recording, so nothing needs cancelling.
    ElapsedQuietNoSpeech: ($) =>
      $.model.voice === "failed" && $.model.voiceError?.code === "no-speech"
        ? $.evolve(VOICE_IDLE)
        : $.model,
    // Before the destination check the mic reads unavailable; the recording proves otherwise.
    AdoptedVoice: ($, { draftHadText, raw }) =>
      $.model.voice === "idle" || $.model.voice === "unavailable"
        ? $.evolve({
            ...VOICE_IDLE,
            voice: "recording",
            voiceRaw: raw,
            voiceDraftHadText: draftHadText,
          })
        : $.model,
    // The indicator stopped this draft's recording while its composer was away, or before the
    // composer that came back claimed it.
    ReceivedVoiceRecording: ($, { file }) => {
      const { fields, uploads } = intake($, messagesFor($.reads.i18n.locale), [file]);
      return $.evolve({
        ...fields,
        ...($.model.voice === "recording" && $.model.voiceRaw ? VOICE_IDLE : {}),
      }).run(...uploads);
    },
    ReceivedVoiceTranscript: ($, { text, target }) => receiveVoiceTranscript($, text, target),
    ReportedAttachments: ($, { present }) => $.emit(ComposerEvents.ChangedAttachments({ present })),
    ReportedSavedKeys: ($, { present }) => $.emit(ComposerEvents.ChangedSavedKeys({ present })),
    ChangedVoiceBusyElsewhere: ($, { busy }) =>
      $.model.voiceBusyElsewhere === busy ? $.model : $.evolve({ voiceBusyElsewhere: busy }),
    ChangedVoiceDestination: ($, { available, noDestination, disconnected }) =>
      $.evolve({
        voiceNoDestination: noDestination,
        voiceDisconnected: disconnected,
        // A dictation under way keeps going; the mic it returns to follows the new choice.
        ...($.model.voice === "idle" || $.model.voice === "unavailable"
          ? { voice: available ? "idle" : "unavailable" }
          : {}),
      }),
    UnavailableVoice: ($, { reason }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve(VOICE_IDLE).send(
        Toast.Owner,
        Toast.add({
          id: "composer-voice-unavailable",
          variant: "error",
          title: m(msg("Voice input is not available")),
          description: reason,
        }),
      );
    },
    SucceededStopVoice: ($, { text, cleanUp }) => {
      if ($.model.voice !== "transcribing") return $.run(...settleVoiceJob($.props));
      if (!cleanUp) {
        return $.combine(($) => insertTranscript($, text), sendHeldForVoice($.model.voiceSend));
      }
      const comment = $.model.voiceTarget === "comment" ? $.model.citationComment : null;
      const question = comment === null ? voiceQuestionOf($.model, $.props) : null;
      const draft = comment?.draft ?? question?.customAnswer ?? $.model.draft;
      const cursor =
        comment !== null
          ? draft.length
          : Math.min(
              (question === null ? $.model.cursor : question.draft.cursor) ?? draft.length,
              draft.length,
            );
      return $.evolve({ voice: "cleaning", voiceTranscript: text }).run(
        CleanUpVoice.make({
          key: storageKeyOf($.props),
          transcript: text,
          draft,
          start: cursor,
          end: cursor,
        }),
      );
    },
    SucceededCleanUpVoice: ($, { text }) =>
      $.model.voice === "cleaning"
        ? $.combine(($) => insertTranscript($, text), sendHeldForVoice($.model.voiceSend))
        : $.model,
    FailedCleanUpVoice: ($) => {
      if ($.model.voice !== "cleaning") return $.model;
      const m = messagesFor($.reads.i18n.locale);
      return $.combine(
        ($) => insertTranscript($, $.model.voiceTranscript ?? ""),
        sendHeldForVoice($.model.voiceSend),
      ).send(
        Toast.Owner,
        Toast.add({
          id: "composer-voice-cleanup",
          variant: "warning",
          title: m(msg("Transcript cleanup failed")),
          description: m(msg("The original transcript was added.")),
        }),
      );
    },
    PressedSkipCleanup: ($) => {
      if ($.model.voice !== "cleaning") return $.model;
      const key = storageKeyOf($.props);
      return $.combine(
        ($) => insertTranscript($, $.model.voiceTranscript ?? ""),
        sendHeldForVoice($.model.voiceSend),
      ).run(Command.interrupt(CleanUpVoice), ...(key === null ? [] : [DropVoiceJob.make({ key })]));
    },
    // apps/web's interruptRecording: the take is dropped and the pill names why.
    InterruptedVoice: ($, { code }) =>
      $.model.voice !== "recording"
        ? $.model
        : cancelVoice($).evolve({
            voice: "failed",
            voiceTarget: $.model.voiceTarget,
            voiceQuestion: $.model.voiceQuestion,
            voiceError: interruptedVoiceError(code),
          }),
    // A failure after Cancel has nothing to report.
    FailedVoice: ($, { error }) =>
      dictating($.model)
        ? $.evolve({
            ...VOICE_IDLE,
            voice: "failed",
            voiceTarget: $.model.voiceTarget,
            voiceQuestion: $.model.voiceQuestion,
            voiceError: error,
          })
        : $.model,
    PressedRetryVoice: ($) => retryVoice($),
    PressedDictationKey: ($, { code, modifiers, at }) => {
      if ($.model.voice === "recording") return finishVoice($);
      if ($.model.voice === "failed") return retryVoice($);
      if ($.model.voice !== "idle" || $.model.voiceBusyElsewhere) return $.model;
      if ($.model.voiceDisconnected !== null) {
        return explainVoiceDisconnected($, $.model.voiceDisconnected);
      }
      if (questionBlocksVoice($)) return $.model;
      return startVoice($).evolve({ voicePress: { code, modifiers, at } });
    },
    // apps/web's useDictationShortcut: hold mode, or auto held past 300 ms, finishes on release.
    ReleasedDictationKey: ($, { code, key, at }) => {
      const press = $.model.voicePress;
      if (press === null) return $.model;
      // macOS can omit the letter keyup while Command is held; releasing a modifier ends it too.
      if (code !== null && code !== press.code && !press.modifiers.includes(key ?? "")) {
        return $.model;
      }
      const finishes = releaseFinishesVoice($, press.at, at);
      return $.combine(
        ($) => $.evolve({ voicePress: null }),
        ($) => (finishes ? toggleVoice($) : $.model),
      );
    },
    LoadedVoiceSetup: ($, { model, language, catalogFailed }) =>
      $.model.voiceSetup === null
        ? $.model
        : // apps/web: on this computer the offered model downloads straight away, beside the mic;
          // with nothing to offer there is a choice to make, which needs the dialog.
          $.model.voiceSetup.inline && model !== null
          ? $.evolve({
              voiceSetup: {
                ...$.model.voiceSetup,
                model,
                language,
                catalogFailed,
                downloading: true,
                error: null,
              },
            }).run(DownloadVoiceModel.make({ modelId: model.id }))
          : $.evolve({
              voiceSetup: {
                ...$.model.voiceSetup,
                open: true,
                inline: false,
                model,
                language,
                catalogFailed,
                error:
                  model !== null
                    ? null
                    : catalogFailed
                      ? msg(
                          "Could not load transcription models. Check the connection and try again.",
                        )
                      : msg(
                          "No model matches your language. Choose a model or change the language in Voice settings.",
                        ),
              },
            }),
    PressedRetryVoiceModels: ($) => {
      const setup = $.model.voiceSetup;
      return setup === null
        ? $.model
        : $.evolve({ voiceSetup: { ...setup, ...NEW_VOICE_SETUP } }).run(
            LoadVoiceSetup.make({ modelId: setup.modelId, benchmarkTier: setup.benchmarkTier }),
          );
    },
    PressedDownloadVoiceModel: ($) => {
      const setup = $.model.voiceSetup;
      if (setup?.model == null || setup.downloading) return $.model;
      return $.evolve({ voiceSetup: { ...setup, downloading: true, error: null } }).run(
        DownloadVoiceModel.make({ modelId: setup.model.id }),
      );
    },
    ReceivedVoiceModelProgress: ($, { downloaded, verifying }) => {
      const setup = $.model.voiceSetup;
      if (setup?.model == null || !setup.downloading) return $.model;
      return $.evolve({
        voiceSetup: { ...setup, model: { ...setup.model, downloaded, verifying } },
      });
    },
    CompletedVoiceModelDownload: ($, { ready, error }) => {
      const setup = $.model.voiceSetup;
      if (setup === null || !setup.downloading) return $.model;
      if (setup.inline) {
        const m = messagesFor($.reads.i18n.locale);
        // A failed inline download opens the dialog, which explains it and offers the retry.
        return ready
          ? $.evolve({ voiceSetup: null }).send(
              Toast.Owner,
              Toast.add({
                id: "composer-voice-ready",
                variant: "success",
                title: m(msg("Voice input is ready")),
                description: m(msg("Press the microphone to start dictating.")),
              }),
            )
          : $.evolve({
              voiceSetup: { ...setup, open: true, inline: false, downloading: false, error },
            });
      }
      // Closed, the next start finds the model ready, or asks for it again.
      if (!setup.open) return $.evolve({ voiceSetup: null });
      return ready
        ? $.evolve({
            voiceSetup: { ...setup, downloading: false, error: null, step: "microphone" },
          }).run(ListVoiceMicrophones.make({}))
        : $.evolve({ voiceSetup: { ...setup, downloading: false, error } });
    },
    PressedCancelVoiceModelDownload: ($) => {
      const model = $.model.voiceSetup?.model;
      return model == null
        ? $.model
        : $.evolve({ voiceSetup: null }).run(CancelVoiceModelDownload.make({ modelId: model.id }));
    },
    DismissedVoiceSetup: ($) => {
      const setup = $.model.voiceSetup;
      // apps/web: closing it leaves a running download going, to show again on the next start.
      return $.evolve({
        voiceSetup: setup?.downloading === true ? { ...setup, open: false } : null,
      });
    },
    PressedOpenVoiceSettings: ($) => $.evolve({ voiceSetup: null }).run(openVoiceSettings),
    ReceivedVoiceMicrophones: ($, { microphones }) =>
      $.model.voiceSetup === null
        ? $.model
        : $.evolve({ voiceSetup: { ...$.model.voiceSetup, microphones } }),
    PressedRefreshVoiceMicrophones: ($) => $.run(ListVoiceMicrophones.make({})),
    PickedVoiceMicrophone: ($, { entry }) => $.run(PreferMicrophone.make({ entry })),
    PressedStartDictating: ($) => $.combine(($) => $.evolve({ voiceSetup: null }), startVoice),
    ReceivedTerminalContext: ($, { record }) => {
      const next = insertContextReference(
        $.model.draft,
        $.model.cursor ?? $.model.draft.length,
        record,
      );
      return editPrompt($, next.text, next.cursor).evolve({
        annotations: (list) => [
          ...list.filter((entry) => entry.contextId !== record.contextId),
          record,
        ],
      });
    },
    ReceivedReviewComment: ($, { comment }) => {
      const comments = $.reads.reviewComments;
      const others = comments.filter((entry) => entry.id !== comment.id);
      // A comment the draft already cites keeps its reference where it is.
      const next =
        others.length < comments.length
          ? { text: $.model.draft, cursor: $.model.cursor }
          : insertContextReference(
              $.model.draft,
              $.model.cursor ?? $.model.draft.length,
              reviewCommentContextReference(comment),
            );
      return writeDraft($, next.text, next.cursor, { reviewComments: [...others, comment] });
    },
    ReceivedHandoff: ($, { handoff }) => {
      if (handoff.remark === true) {
        const next = addRemark(
          { text: $.model.draft, reviewComments: $.reads.reviewComments },
          handoff,
        );
        return writeDraft($, next.text, $.model.cursor, { reviewComments: next.reviewComments });
      }
      const next = appendHandoff(
        { text: $.model.draft, reviewComments: $.reads.reviewComments },
        handoff,
      );
      return writeDraft($, next.text, next.text.length, { reviewComments: next.reviewComments });
    },
    ReceivedReviewCommentMoves: ($, { comments }) => {
      const moved = new Map(comments.map((comment) => [comment.id, comment]));
      const held = $.reads.reviewComments;
      if (!held.some((comment) => moved.has(comment.id))) return $;
      // A comment can move to other lines, so its chip label follows the record.
      const references = new Map(
        comments.map((comment) => {
          const reference = reviewCommentContextReference(comment);
          return [reference.contextId, reference] as const;
        }),
      );
      const next = replaceComposerContextReferencesWithCaret(
        $.model.draft,
        $.model.cursor ?? $.model.draft.length,
        (occurrence) => {
          const reference = references.get(occurrence.contextId);
          return reference === undefined
            ? occurrence.source
            : formatComposerContextReference(reference);
        },
      );
      return writeDraft($, next.text, $.model.cursor === null ? null : next.caret, {
        reviewComments: held.map((comment) => moved.get(comment.id) ?? comment),
      });
    },
    ReceivedReviewCommentRemoval: ($, { id }) => {
      const next = withoutReference($.model.draft, $.model.cursor, reviewCommentContextId(id));
      return writeDraft($, next.text, next.cursor, {
        reviewComments: $.reads.reviewComments.filter((entry) => entry.id !== id),
      });
    },
    ReceivedCitation: ($, { citation }) => {
      // apps/web's canInsertComposerText: a choice-only or answered question leaves nowhere to
      // put the quote. The draft stays editable while it records.
      const question = openQuestion($.model, $.props);
      if (question !== null && !answerTyping(question, $.props)) {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "composer-not-ready",
            variant: "warning",
            title: m(msg("The composer is not ready")),
            description: m(
              msg("Try citing the selection after the connection or pending input is resolved."),
            ),
          }),
        );
      }
      const next = insertCitation($.model.draft, $.model.cursor ?? $.model.draft.length, citation);
      return writeDraft($, next.text, next.cursor).evolve({
        panel: "none",
        citationComment: {
          start: next.start,
          draft: "",
          removeOnCancel: next.spaces,
          atSource: true,
          confirmingDiscard: false,
        },
      });
    },
    PressedCitationSource: ($, { path }) => $.run(OpenCitationSource.make({ path })),
    PressedCitationComment: ($, { start }) => {
      const match = citationAt($.model.draft, start);
      return match === null
        ? $.model
        : $.evolve({
            citationComment: {
              start,
              draft: match.citation.comment ?? "",
              removeOnCancel: null,
              atSource: false,
              confirmingDiscard: false,
            },
          });
    },
    ChangedCitationComment: ($, { draft }) => {
      const open = $.model.citationComment;
      if (open === null) return $.model;
      // apps/web saves an open comment into the draft a thread switch leaves, so the saved draft
      // carries it already: this composer remounts per thread with nothing to save on the way out.
      const saved = citationAt($.model.draft, open.start)?.citation.comment;
      const text =
        citationCommentDismissal(draft, saved) === "commit"
          ? (withCitationComment($.model.draft, open.start, draft)?.text ?? $.model.draft)
          : $.model.draft;
      const persist = persistAttachments($, $.model.attachments, text);
      const step = $.evolve({ citationComment: { ...open, draft, confirmingDiscard: false } });
      return persist === null ? step : step.run(persist);
    },
    SubmittedCitationComment: ($, { send }) => {
      const open = $.model.citationComment;
      if (open === null || open.draft.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) {
        return $.model;
      }
      return send
        ? $.combine(saveCitationComment, ($) =>
            sendOrWarn($, false, messagesFor($.reads.i18n.locale)),
          )
        : saveCitationComment($);
    },
    CancelledCitationComment: ($) => {
      const open = $.model.citationComment;
      if (open === null) return $.model;
      if (open.confirmingDiscard) return keepEditingCitationComment($);
      const saved = citationAt($.model.draft, open.start)?.citation.comment;
      return citationCommentChanged(open.draft, saved)
        ? $.evolve({ citationComment: { ...open, confirmingDiscard: true } }).run(
            HtmlCommand.focus(CitationKeepEditingRef, silent),
          )
        : discardCitationComment($);
    },
    PressedDiscardCitationComment: ($) => discardCitationComment($),
    PressedKeepEditingCitationComment: ($) => keepEditingCitationComment($),
    PressedCitationCommentField: ($) => {
      const open = $.model.citationComment;
      return open === null || !open.confirmingDiscard
        ? $.model
        : $.evolve({ citationComment: { ...open, confirmingDiscard: false } });
    },
    // Dictation refocuses the field when it lands; the question keeps focus so Enter cannot save.
    FocusedCitationCommentField: ($) =>
      $.model.citationComment?.confirmingDiscard === true
        ? $.run(HtmlCommand.focus(CitationKeepEditingRef, silent))
        : $.model,
    DismissedCitationComment: ($) => {
      const open = $.model.citationComment;
      if (open === null) return $.model;
      const saved = citationAt($.model.draft, open.start)?.citation.comment;
      switch (citationCommentDismissal(open.draft, saved)) {
        case "keep-open":
          return $.model;
        case "commit":
          return saveCitationComment($);
        case "close":
          return $.evolve({ citationComment: null });
      }
    },
    // apps/web: the timeline virtualizes rows, so the editor goes back to the chip, still open.
    LostCitationSource: ($) => {
      const open = $.model.citationComment;
      return open === null || !open.atSource
        ? $.model
        : $.evolve({ citationComment: { ...open, atSource: false } });
    },
    ChangedNotices: ($) => {
      const { notices } = viewOf($);
      const phase = notices.connection?.phase;
      // Each reconnect gets its own grace period, including a later one to the same machine.
      const reconnecting = phase === "connecting" || phase === "reconnecting";
      return $.evolve({
        ...(reconnecting ? {} : { reconnectGraceFor: null }),
        ...(notices.connection === null ? { disconnectOfferedFor: null } : {}),
      });
    },
    ElapsedReconnectGrace: ($, { environmentId }) => $.evolve({ reconnectGraceFor: environmentId }),
    PressedRetryConnection: ($, { environmentId }) =>
      $.run(RetryConnection.make({ environmentId })),
    PressedReloadPage: ($) => $.run(ReloadPage.make({})),
    DismissedServerUpdate: ($, { key }) => $.evolve({ dismissedServerUpdate: key }),
    ElapsedDisconnectDelay: ($, { environmentId }) =>
      $.evolve({ disconnectOfferedFor: environmentId }),
    PressedDisconnectServer: ($, { environmentId }) =>
      $.run(DisconnectServer.make({ environmentId })),
    // The disconnect can outlast the user's stay on this thread; leave wherever they went since.
    SucceededDisconnectServer: ($, { stayed }) =>
      stayed ? $.run(Router.replace(AppRoute, AppRoute.Home()).pipe(Command.asNoop)) : $.model,
    ReceivedReplaceRequest: (
      $,
      {
        seq,
        id,
        text: sentText,
        attachments: existing,
        previews,
        annotations,
        threadMentions,
        replyTo,
      },
    ) => {
      const text = restoreTrailingTokenSpace(
        stripAttachmentOnlyBootstrapPrompt(sentText),
        collectComposerPromptInlineTokens,
      );
      // The draft's own attachments wait with its text until the edit ends.
      const previous = $.model.replacing ?? {
        previousDraft: $.model.draft,
        previousAttachments: $.model.attachments,
        previousPreviews: $.model.previews,
        previousContext: {
          annotations: $.model.annotations,
          threadMentions: $.model.threadMentions,
          replyTo: $.model.replyTo,
        },
      };
      return $.combine(
        ($) => ($.model.replacing === null ? saveDraftNow($) : $.model),
        ($) =>
          writeDraft($, text, text.length, { placeCaret: true, persist: false })
            .evolve({
              replacing: {
                id,
                previousDraft: previous.previousDraft,
                previousAttachments: previous.previousAttachments,
                previousPreviews: previous.previousPreviews,
                ...(previous.previousContext === undefined
                  ? {}
                  : { previousContext: previous.previousContext }),
                existing,
                existingPreviews: previews,
              },
              attachments: [],
              previews: {},
              // apps/web's hydrateQueuedEditContext: the message's records become the draft's chips.
              annotations: annotations ?? [],
              threadMentions: threadMentions ?? [],
              replyTo: replyTo ?? null,
            })
            .emit(ComposerEvents.HandledRequest({ seq })),
      );
    },
    CancelledReplacement: ($) => {
      const replacing = $.model.replacing;
      if (replacing === null) return $.model;
      return endReplacement($, replacing, false).emit(
        ComposerEvents.CancelledReplacement({ id: replacing.id }),
      );
    },
    ReceivedCancelReplacementRequest: ($, { seq }) => {
      const replacing = $.model.replacing;
      const handled = ComposerEvents.HandledRequest({ seq });
      if (replacing === null) return $.emit(handled);
      return endReplacement($, replacing, false).emit(
        ComposerEvents.CancelledReplacement({ id: replacing.id }),
        handled,
      );
    },
    ReceivedLimitRecovery: ($, { notice }) => $.evolve({ limitRecovery: notice }),
    PassedRecoveryDeadline: ($, { at }) =>
      $.model.passedRecoveryDeadlines.includes(at)
        ? $.model
        : $.evolve({ passedRecoveryDeadlines: (list) => [...list, at] }),
    PressedRecoveryAction: ($, { action }) => {
      const notice = $.model.limitRecovery;
      const threadId = $.props.threadId;
      if (notice === null || notice.resetAt === null || threadId === undefined) return $.model;
      const view = limitRecoveryView(notice, $.model.passedRecoveryDeadlines);
      if (action === "snooze" && !view.snoozed && view.resetPassed) {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "composer-limit-recovery",
            variant: "error",
            title: m(msg("Could not snooze thread")),
            description: m(msg("The reset time has passed. Retry the thread manually.")),
          }),
        );
      }
      return $.evolve({ recoveryPending: action }).run(
        UpdateLimitRecovery.make({
          threadId,
          action,
          limitRecovery: {
            runId: notice.runId,
            resetAt: notice.resetAt,
            ...(action === "resume" ? { autoResume: !view.scheduled } : { snooze: !view.snoozed }),
          },
        }),
      );
    },
    CompletedRecoveryAction: ($) => $.evolve({ recoveryPending: null }),
    FailedRecoveryAction: ($, { action, message }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({ recoveryPending: null }).send(
        Toast.Owner,
        Toast.add({
          id: "composer-limit-recovery",
          variant: "error",
          title:
            action === "resume"
              ? m(msg("Could not change auto-resume"))
              : m(msg("Could not snooze thread")),
          description: m(message),
        }),
      );
    },
    ReceivedProviderStatus: ($, { notice }) => $.evolve({ providerStatus: notice }),
    PressedRefreshProviderStatus: ($) => {
      const notice = $.model.providerStatus;
      return notice === null || $.model.providerRefreshing
        ? $.model
        : $.evolve({ providerRefreshing: true }).run(
            RefreshProviderStatus.make({ instanceId: notice.instanceId }),
          );
    },
    CompletedRefreshProviderStatus: ($) => $.evolve({ providerRefreshing: false }),
    CheckedCodexFeedback: ($, { started, command, reason }) => {
      const key = threadKeyOf($.props);
      if (!started || $.props.threadId === undefined) {
        return $.send(Toast.Owner, codexThreadNeeded(messagesFor($.reads.i18n.locale)));
      }
      const upload = UploadCodexFeedback.make({
        key,
        threadId: $.props.threadId,
        command,
        ...(reason === undefined ? {} : { reason }),
      });
      // The draft clears as the upload starts, unless it was edited meanwhile; a reply stays.
      return $.model.draft.trim() === command
        ? writeDraft($, "", 0).evolve(typingStopped($.model)).run(upload)
        : $.run(upload);
    },
    PressedCopyFeedbackId: ($, { feedbackId }) => $.run(CopyFeedbackId.make({ feedbackId })),
    FailedCopyFeedbackId: ($, { message }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "composer-copy-feedback-id",
          variant: "error",
          title: m(msg("Could not copy thread ID")),
          description: message === "" ? m(msg("An error occurred.")) : message,
        }),
      );
    },
    DismissedFeedback: ($, { id }) =>
      $.run(
        CodexFeedbackSubmissions.set(
          threadKeyOf($.props),
          $.reads.feedback.filter((submission) => submission.id !== id),
        ),
      ),
    DismissedProviderStatus: ($, { key }) =>
      $.run(DismissedProviderStatuses.set([...$.reads.dismissedProviderStatus, key])),
    ReceivedCodexCliNotice: ($, { notice }) => $.evolve({ codexCliNotice: notice }),
    // apps/web hides it for 14 days on this device.
    DismissedCodexCliNotice: ($) => {
      const notice = $.model.codexCliNotice;
      return notice === null
        ? $.model
        : $.run(
            StoredCodexCliNoticeDismissals.set(
              hideCodexCliNotice(
                $.reads.codexCliDismissals,
                notice.environmentId,
                notice.instanceId,
                appClockMs($.reads.now),
              ),
            ),
          );
    },
    PressedSetUpProvider: ($) => {
      const notice = $.model.providerStatus;
      if (notice === null) return $.model;
      // Welcome sets up only its first-class rows; another instance opens its provider settings.
      return notice.welcomeGuided
        ? $.evolve({ panel: "none" }).run(
            OpenWelcomeSetup.make({
              environmentId: notice.environmentId,
              instanceId: notice.instanceId,
            }),
          )
        : $.evolve({ panel: "none" }).run(
            openProviderSettings(notice.environmentId, notice.instanceId),
          );
    },
    PressedOpenProviderSetup: ($, { instanceId }) =>
      $.evolve({ panel: "none" }).run(openProviderSettings($.props.environmentId, instanceId)),
    ReceivedProjectClone: ($, { clone }) => $.evolve({ projectClone: clone }),
    PressedProjectCloneAction: ($, { action }) => {
      const { environmentId, projectId } = $.props;
      return projectId === undefined || environmentId === undefined
        ? $.model
        : $.run(RunProjectCloneAction.make({ environmentId, projectId, action }));
    },
    // As the clone toast's Remove project: a draft on screen that went with it leaves for home.
    RemovedClonedProject: ($, { draftIds }) => {
      const own = $.props.draftKey === undefined ? null : draftIdOfComposerKey($.props.draftKey);
      return own !== null && draftIds.includes(own)
        ? $.run(Router.replace(AppRoute, AppRoute.Home()).pipe(Command.asNoop))
        : $.model;
    },
    FailedProjectCloneAction: ($, { action, message }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "composer-project-clone",
          variant: "error",
          title:
            action === "cancel"
              ? m(msg("Failed to cancel clone"))
              : action === "retry"
                ? m(msg("Failed to retry clone"))
                : m(msg("Failed to remove project")),
          description: m(message),
        }),
      );
    },
    FailedDisconnectServer: ($, { message }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.add({
          id: "composer-disconnect-server",
          variant: "error",
          title: m(msg("Could not disconnect server")),
          description: m(message),
        }),
      );
    },
  },
  subscriptions: ({ props, model: stored, queries }) => {
    const model = withData(stored, queries, props);
    const onScreen = props.onScreen !== false;
    const oversized = oversizedUploads(model, props.environmentId);
    const persistKey = persistKeyOf({ model, props });
    return [
      (oversized.length > 0 || model.limitHeld.length > 0) &&
        Subscription.make("upload-limit", JSON.stringify(oversized), () =>
          Stream.succeed(ComposerMessage.ChangedUploadLimit({ oversized })),
        ),
      persistDraftContext(model.replacing === null ? storageKeyOf(props) : null, {
        annotations: model.annotations,
        threadMentions: model.threadMentions,
        replyTo: model.replyTo,
      }),
      // Typing saves once it pauses: each edit is a new key, which restarts the wait. A closing tab
      // is hidden first, and a composer that goes away saves what is left.
      model.unsavedEdits > 0 &&
        Subscription.make("draft-autosave", model.unsavedEdits, () =>
          Stream.fromEffect(
            Effect.gen(function* () {
              if (persistKey !== null) {
                yield* (yield* ComposerApi.ComposerApi).holdUnsavedEdits(persistKey, () =>
                  draftToSave(model),
                );
              }
              yield* Effect.sleep(DRAFT_SAVE_DELAY);
              return ComposerMessage.PausedTyping();
            }),
          ),
        ),
      persistKey !== null &&
        model.unsavedEdits === 0 &&
        model.saveRefused !== true &&
        Subscription.make("draft-edits-saved", persistKey, (key) =>
          Stream.fromEffect(
            Effect.gen(function* () {
              yield* (yield* ComposerApi.ComposerApi).dropUnsavedEdits(key);
            }),
          ).pipe(Stream.drain),
        ),
      persistKey !== null &&
        Subscription.make("draft-save-on-close", persistKey, (key) =>
          Stream.unwrap(
            Effect.gen(function* () {
              return (yield* ComposerApi.ComposerApi).saveUnsavedEditsOnClose(key);
            }),
          ),
        ),
      (model.unsavedEdits > 0 || model.saveRefused === true) &&
        HtmlSubscription.onVisibility((visible) =>
          visible ? undefined : ComposerMessage.HidPage(),
        ),
      model.notices.connection !== null &&
        model.notices.connection.canDisconnect &&
        model.disconnectOfferedFor !== model.notices.connection.environmentId &&
        Subscription.make(
          "disconnect-delay",
          model.notices.connection.environmentId,
          (environmentId) =>
            Stream.fromEffect(
              Effect.sleep(DISCONNECT_DELAY).pipe(
                Effect.as(ComposerMessage.ElapsedDisconnectDelay({ environmentId })),
              ),
            ),
        ),
      // apps/web's retargeted draft: uploads on the machine it left can't go with it.
      uploadsOnOtherMachine(model.attachments, props.environmentId).length > 0 &&
        Subscription.make("moved-uploads", props.environmentId, (environmentId) =>
          Stream.make(ComposerMessage.MovedUploadsMachine({ environmentId })),
        ),
      awaitingReconnectGrace(model) !== null &&
        Subscription.make("reconnect-grace", awaitingReconnectGrace(model), (environmentId) =>
          environmentId === null
            ? Stream.empty
            : Stream.fromEffect(
                Effect.sleep(RECONNECT_WARNING_GRACE).pipe(
                  Effect.as(ComposerMessage.ElapsedReconnectGrace({ environmentId })),
                ),
              ),
        ),
      model.historyLoading !== null &&
        model.historyLoading.page !== props.promptHistoryEarlier &&
        Subscription.make("earlier-prompts", model.historyLoading.page, () =>
          Stream.succeed(ComposerMessage.ReceivedEarlierPrompts()),
        ),
      props.pendingQuestion != null &&
        props.pendingQuestion.requestId !== model.shownQuestion &&
        props.pendingQuestion.requestId !== model.heldQuestion &&
        Subscription.make("question-arrival", props.pendingQuestion.requestId, (requestId) => {
          const key = storageKeyOf(props);
          const pending = props.pendingQuestion;
          const files =
            props.threadId === undefined || pending == null
              ? []
              : readQuestionFiles(props.environmentId, props.threadId, pending);
          return Stream.fromEffect(
            Effect.map(AtomRegistry.AtomRegistry, (registry) => {
              const stored =
                key === null ? null : registry.get(PendingQuestionDrafts.family(key))[requestId];
              return ComposerMessage.ArrivedQuestion({
                requestId,
                ...(stored?.draft == null ? {} : { stored: stored.draft }),
                ...(files.length === 0 ? {} : { files }),
              });
            }),
          );
        }),
      // Saved once the question is shown, which restores the files saved before.
      props.pendingQuestion != null &&
        props.threadId !== undefined &&
        (props.pendingQuestion.requestId === model.shownQuestion ||
          props.pendingQuestion.requestId === model.heldQuestion) &&
        Subscription.make(
          "question-files",
          JSON.stringify([
            props.environmentId,
            props.threadId,
            props.pendingQuestion,
            savedQuestionFiles(model, props.pendingQuestion.requestId),
          ]),
          () => {
            const pending = props.pendingQuestion;
            const threadId = props.threadId;
            return pending == null || threadId === undefined
              ? Stream.empty
              : Stream.fromEffect(
                  Effect.sync(() =>
                    saveQuestionFiles(
                      props.environmentId,
                      threadId,
                      pending,
                      savedQuestionFiles(model, pending.requestId),
                    ),
                  ),
                ).pipe(Stream.drain);
          },
        ),
      props.pendingQuestion != null &&
        storageKeyOf(props) !== null &&
        Subscription.make(
          "question-draft",
          JSON.stringify([storageKeyOf(props), props.pendingQuestion, model.questionDraft]),
          () => {
            const key = storageKeyOf(props);
            const pending = props.pendingQuestion;
            const draft = model.questionDraft;
            return key === null || pending == null
              ? Stream.empty
              : Stream.fromEffect(
                  Effect.map(AtomRegistry.AtomRegistry, (registry) =>
                    registry.update(PendingQuestionDrafts.family(key), (stored) =>
                      withQuestionDraft(stored, pending, draft),
                    ),
                  ),
                ).pipe(Stream.drain);
          },
        ),
      // apps/web marks a draft holding text while the turn runs; the server ends the turn.
      ...(() => {
        const hasContent = model.draft.trim().length > 0 || model.attachments.length > 0;
        const key = storageKeyOf(props);
        const next = !hasContent ? null : props.isRunning ? key : (model.followUpDraftKey ?? null);
        return next === (model.followUpDraftKey ?? null)
          ? []
          : [
              Subscription.make(
                `follow-up-draft:${next}`,
                Stream.succeed(ComposerMessage.ChangedFollowUpDraft({ key: next })),
              ),
            ];
      })(),
      // Only hold incoming questions while a turn is running or a question is already pending/held.
      model.typingEdits > 0 &&
        (props.isRunning || props.pendingQuestion != null || model.heldQuestion !== null) &&
        Subscription.make("typing-idle", String(model.typingEdits), () =>
          Stream.fromEffect(
            Effect.sleep(TYPING_IDLE).pipe(Effect.as(ComposerMessage.ElapsedTypingIdle())),
          ),
        ),
      props.request != null &&
        Subscription.make(
          `request:${props.request.seq}`,
          Stream.succeed(requestMessage(props.request.seq, props.request.ask)),
        ),
      // The desktop drops a capture's overlay after 6 s, so its tile stops waiting then too.
      ...model.snapShotLandings.map(
        ({ id, previewUrl }) =>
          previewUrl === null &&
          Subscription.make(
            `snap-shot-landing:${id}`,
            Stream.fromEffect(
              Effect.sleep("6 seconds").pipe(
                Effect.as(ComposerMessage.ExpiredSnapShotLanding({ id })),
              ),
            ),
          ),
      ),
      Subscription.make("prompt-stash", stashMessages),
      // apps/web's SnapShotCoordinator: desktop window captures land in the focused side chat's
      // draft, else in the active main draft.
      onScreen &&
        (props.sideChat !== true || props.takesSnapShots === true) &&
        Subscription.make(
          "snap-shots",
          props.sideChat === true ? (props.threadId ?? null) : null,
          (sideChat) => snapShotMessages({ sideChat }),
        ),
      props.threadId !== undefined &&
        Subscription.make("preview-deliveries", props.threadId, (threadId) =>
          Stream.unwrap(
            Effect.map(PreviewComposerInbox, (inbox) =>
              inbox.receive(threadId).pipe(
                Stream.map((delivery) =>
                  ComposerMessage.ReceivedPreviewDelivery({
                    files: [...delivery.files],
                    ...(delivery.localPaths === undefined
                      ? {}
                      : { localPaths: [...delivery.localPaths] }),
                    annotation: delivery.annotation,
                    send: delivery.send,
                  }),
                ),
              ),
            ),
          ),
        ),
      props.threadId !== undefined &&
        Subscription.make("composer-limit-recovery", props.threadId, (threadId) =>
          Stream.unwrap(
            Effect.map(ComposerApi.ComposerApi, (api) =>
              api
                .limitRecovery(threadId)
                .pipe(Stream.map((notice) => ComposerMessage.ReceivedLimitRecovery({ notice }))),
            ),
          ),
        ),
      ...recoveryDeadlines(model).map((at) =>
        Subscription.make("composer-recovery-deadline", at, (deadline) =>
          Stream.fromEffect(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* Effect.sleep(Math.max(0, Date.parse(deadline) - now));
              return ComposerMessage.PassedRecoveryDeadline({ at: deadline });
            }),
          ),
        ),
      ),
      Subscription.make("composer-provider-status", props.provider, (instanceId) =>
        Stream.unwrap(
          Effect.map(ComposerApi.ComposerApi, (api) =>
            api
              .providerStatus(instanceId)
              .pipe(Stream.map((notice) => ComposerMessage.ReceivedProviderStatus({ notice }))),
          ),
        ),
      ),
      Subscription.make("composer-codex-cli-notice", props.provider, (instanceId) =>
        Stream.unwrap(
          Effect.map(ComposerApi.ComposerApi, (api) =>
            api
              .codexCliNotice(instanceId)
              .pipe(Stream.map((notice) => ComposerMessage.ReceivedCodexCliNotice({ notice }))),
          ),
        ),
      ),
      props.projectId !== undefined &&
        Subscription.make("composer-project-clone", props.projectId, (projectId) =>
          Stream.unwrap(
            Effect.map(ComposerApi.ComposerApi, (api) =>
              api
                .projectClone(projectId)
                .pipe(Stream.map((clone) => ComposerMessage.ReceivedProjectClone({ clone }))),
            ),
          ),
        ),
      scanningWorkspace(model, props) &&
        Subscription.make("composer-workspace-catalog", workspaceScanKey(props), (key) =>
          Stream.unwrap(
            Effect.map(ComposerApi.ComposerApi, (api) =>
              Stream.fromEffect(
                api
                  .refreshWorkspace({ instanceId: props.provider, cwd: props.cwd })
                  .pipe(Effect.as(ComposerMessage.FinishedWorkspaceScan({ key }))),
              ),
            ),
          ),
        ),
      props.runtimeMode !== undefined &&
        Subscription.make("composer-default-runtime-mode", defaultRuntimeModeMessages),
      props.threadId !== undefined &&
        !props.isRunning &&
        Subscription.make("prompt-suggestion", props.threadId, (threadId) =>
          Stream.unwrap(
            Effect.map(ComposerApi.ComposerApi, (api) =>
              api.promptSuggestion(threadId).pipe(
                Stream.map((text) => ComposerMessage.ReceivedPromptSuggestion({ text })),
                Stream.catch(() => Stream.empty),
              ),
            ),
          ),
        ),
      props.onScreen !== false &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (press.defaultPrevented || press.composing) return undefined;
            const active = typeof document === "undefined" ? null : focusedActiveElement();
            // With a side chat open, only the chat the press belongs to acts on it.
            const sideChat = props.sideChat === true ? (props.threadId ?? null) : null;
            if (!composerOwnsPress(sideChat, active)) return undefined;
            // apps/web: Escape cancels dictation unless a dialog, drawer, menu or find bar takes it.
            if (
              press.key === "Escape" &&
              !press.modal &&
              dictating(model) &&
              model.panel !== "stash" &&
              !escapeTakenBeforeDictation(active)
            ) {
              return ComposerMessage.CancelledVoice();
            }
            // apps/web: the open stash takes its keys from the page, its drawer and the prompt, but
            // Enter on another of the drawer's buttons presses that button.
            if (
              !press.modal &&
              (!press.editable || active?.closest("[data-slot=composer-stash-menu]"))
            ) {
              const stashKey =
                press.key === "Enter" && active?.closest("[data-stash-delete]")
                  ? null
                  : stashKeyMessage(press, model);
              if (stashKey !== null) return stashKey;
              if (press.key === "Escape" && model.panel === "stash") {
                return ComposerMessage.DismissedPanels();
              }
            }
            // apps/web's closesOnEscape: the usage limits card the user opened goes before Stop. A
            // held Escape that closed a dialog must not also close it.
            if (
              press.key === "Escape" &&
              !press.repeat &&
              !press.modal &&
              !press.editable &&
              !press.shift &&
              !press.alt &&
              !press.meta &&
              !press.ctrl &&
              model.usageLimits !== null &&
              !dictating(model) &&
              !escapeTakenBeforeDictation(active)
            ) {
              return ComposerMessage.DismissedUsageLimits();
            }
            const option = questionOptionForKey(press, model, props);
            if (option !== null) {
              return press.repeat
                ? undefined
                : ComposerMessage.PickedQuestionOption({ value: option });
            }
            if (press.repeat) return undefined;
            // Every composer binding outside the prompt takes a modifier. apps/web's type-to-focus: a
            // printable key with nothing editable or interactive focused goes into the prompt.
            if (!press.meta && !press.ctrl && !press.alt) {
              return shouldTypeToFocusComposer(press, active)
                ? ComposerMessage.TypedAwayFromPrompt({ key: press.key })
                : undefined;
            }
            const focused = active?.getAttribute("data-composer-key") === composerFocusKey(props);
            const command = resolveComposerCommand(press, model, props, focused);
            if (command === null || PROMPT_COMMANDS.has(command)) return undefined;
            if (!handlesDocumentCommand(command, model, props)) return undefined;
            // apps/web: dictation blurs the prompt, and off a Mac its Ctrl+Enter submits it.
            if (
              command === "thread.steerQueuedMessage" &&
              model.voice !== "idle" &&
              isPlainCtrlEnter(press)
            ) {
              return undefined;
            }
            // apps/web: Mod+S neither stashes nor restores behind a dialog or context menu, and the
            // message still cancels the browser's save dialog.
            if (command === "composer.stash" && press.modal) {
              return ComposerMessage.PressedStashShortcutBehindModal();
            }
            // apps/web's isComposerBehindModal: no composer shortcut acts behind a modal, unless
            // this composer sits in it, as a side chat in the narrow right panel does. A dictation
            // already running still stops, and the composer's own voice setup takes the press.
            if (
              press.modal &&
              !composerInModalOf(active, props) &&
              !(
                command === "composer.dictation" &&
                (model.voice !== "idle" || model.voiceSetup?.open === true)
              )
            ) {
              return undefined;
            }
            // apps/web: Mod+S typed in a field outside the composer and its popups is not a stash.
            if (
              command === "composer.stash" &&
              press.editable &&
              !focused &&
              model.panel === "none" &&
              !activeElementMatches('[data-workspace-area="composer"]')
            ) {
              return undefined;
            }
            return command === "composer.dictation"
              ? ComposerMessage.PressedDictationKey({
                  code: press.code || press.key,
                  modifiers: (
                    [
                      ["Alt", press.alt],
                      ["Control", press.ctrl],
                      ["Meta", press.meta],
                      ["Shift", press.shift],
                    ] as const
                  ).flatMap(([name, down]) => (down ? [name] : [])),
                  at: press.timeStamp,
                })
              : ComposerMessage.PressedShortcut({ command });
          },
          { preventDefault: true },
        ),
      model.stopPhase === "pending" &&
        Subscription.make(
          "stop-wait",
          Stream.fromEffect(
            Effect.as(Effect.sleep(STOP_PENDING_MAX), ComposerMessage.ElapsedStopWait()),
          ),
        ),
      model.sendPress !== null &&
        Subscription.make(
          "send-press",
          [model.sendPress.x, model.sendPress.y, model.sendPress.source],
          (): Stream.Stream<ComposerMessage> =>
            Stream.fromEffect(
              Effect.as(
                Effect.sleep(Duration.millis(SEND_REPEAT_STOP_GUARD_MS)),
                ComposerMessage.ExpiredSendPress(),
              ),
            ),
        ),
      (model.stopPhase === "pending" || model.stopPhase === "timedOut") &&
        !props.isRunning &&
        Subscription.make("stop-landed", Stream.succeed(ComposerMessage.StoppedRun())),
      model.usageLimits !== null &&
        (model.usageLimits.key !== usageLimitsKey(props) ||
          model.usageLimits.running !== props.isRunning) &&
        Subscription.make(
          "usage-limits-scope",
          Stream.succeed(
            ComposerMessage.ChangedUsageLimitsScope({
              key: usageLimitsKey(props),
              running: props.isRunning,
            }),
          ),
        ),
      model.stopPhase === "landed" &&
        Subscription.make(
          "stop-guard",
          props.isRunning,
          (running): Stream.Stream<ComposerMessage> =>
            running
              ? Stream.succeed(ComposerMessage.EndedStopGuard())
              : Stream.fromEffect(
                  Effect.as(
                    Effect.sleep(STOP_LANDED_CLICK_GUARD),
                    ComposerMessage.EndedStopGuard(),
                  ),
                ),
        ),
      // apps/web's Permissions menu: Tab closes it onto its trigger. The kit menu takes Tab in its
      // own capture listener, so this listens in the capture phase, before it. While a turn runs
      // it also takes the bare Command (Ctrl elsewhere) press that flips Send to the alternate.
      props.onScreen !== false &&
        (model.pickerPermissionsOpen || props.isRunning) &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (
              model.pickerPermissionsOpen &&
              press.key === "Tab" &&
              !press.shift &&
              !press.alt &&
              !press.ctrl &&
              !press.meta
            ) {
              return ComposerMessage.ToggledPickerPermissions({ open: false });
            }
            return props.isRunning && !model.alternateHeld && press.key === ALTERNATE_MODIFIER_KEY
              ? ComposerMessage.ChangedAlternateModifier({ held: true })
              : undefined;
          },
          { capture: true, preventDefault: true },
        ),
      model.alternateHeld &&
        HtmlSubscription.onDocument(
          "keyup",
          (release) =>
            release.key === ALTERNATE_MODIFIER_KEY || !alternateModifierOf(release)
              ? ComposerMessage.ChangedAlternateModifier({ held: false })
              : undefined,
          { capture: true },
        ),
      model.holdingRestoreKey &&
        HtmlSubscription.onDocument("keyup", (release) =>
          release.key === "Enter" ? ComposerMessage.ReleasedRestoreKey() : undefined,
        ),
      model.voicePress !== null &&
        HtmlSubscription.onDocument("keyup", (release) =>
          ComposerMessage.ReleasedDictationKey({
            code: release.code || release.key,
            key: release.key,
            at: release.timeStamp,
          }),
        ),
      // Tailwind's `max-sm`, which apps/web's useMediaQuery reads.
      onScreen &&
        HtmlSubscription.onMediaQuery("(width < 40rem)", (mobile) =>
          ComposerMessage.ChangedMobileViewport({ mobile }),
        ),
      // apps/web useHasSoftwareKeyboard: a touchscreen laptop's primary pointer stays fine, and
      // Android's stays coarse in desktop-site mode.
      onScreen &&
        HtmlSubscription.onMediaQuery("(pointer: coarse)", (coarse) =>
          ComposerMessage.ChangedPrimaryPointer({ coarse }),
        ),
      // A window has one blur listener per instance, so a held restore key, dictation chord and
      // alternate modifier all let go through one message.
      (model.holdingRestoreKey || model.voicePress !== null || model.alternateHeld) &&
        HtmlSubscription.onWindow("blur", (blur) =>
          ComposerMessage.BlurredWindow({ at: blur.timeStamp }),
        ),
      // apps/web: a dictation keeps recording into its draft when the thread is switched away
      // from; the only hidden composer with work here is the one that owns it.
      voiceShown(model) && voiceOwnerSubscription(model, props),
      Subscription.make("attachments-present", String(holdsAttachments(model)), (present) =>
        Stream.succeed(ComposerMessage.ReportedAttachments({ present: present === "true" })),
      ),
      Subscription.make(
        "saved-keys-present",
        String(pastedSecretReferenceFiles(model.draft).length > 0),
        (present) =>
          Stream.succeed(ComposerMessage.ReportedSavedKeys({ present: present === "true" })),
      ),
      // apps/web: a draft keeps its recording and transcription when its composer leaves, takes
      // the recording back on return, and receives a transcript that lands meanwhile.
      storageKeyOf(props) !== null &&
        Subscription.make("voice-draft", storageKeyOf(props) ?? "", voiceDraftMessages),
      // apps/web's useQuietNoSpeech: silence is not a failure, so its note clears itself.
      model.voice === "failed" &&
        model.voiceError?.code === "no-speech" &&
        Subscription.make(
          "quiet-no-speech",
          Stream.fromEffect(
            Effect.as(Effect.sleep(QUIET_NO_SPEECH_MS), ComposerMessage.ElapsedQuietNoSpeech()),
          ),
        ),
      onScreen &&
        model.voice !== "unavailable" &&
        storageKeyOf(props) !== null &&
        Subscription.make("voice-busy", storageKeyOf(props) ?? "", voiceBusyMessages),
      // apps/web's text-field dictation ends with its editor, so a closed comment drops it too.
      model.voiceTarget === "comment" &&
        model.citationComment === null &&
        voiceShown(model) &&
        Subscription.make(
          "closed-comment-dictation",
          Stream.make(ComposerMessage.CancelledVoice()),
        ),
      model.voiceSetup?.downloading === true &&
        model.voiceSetup.model !== null &&
        Subscription.make("voice-model-progress", model.voiceSetup.model.id, (modelId) =>
          voiceModelProgress(modelId),
        ),
      model.voiceSetup?.step === "microphone" &&
        Subscription.make("voice-microphone-changes", microphoneChanges),
      model.voice === "recording" && Subscription.make("voice-interruptions", voiceInterruptions),
      onScreen && Subscription.make("voice-destination", voiceDestinationChanges),
      onScreen && Subscription.make("voice-raw-choice", voiceRawChoiceChanges),
      model.attachments.some((attachment) => attachment.type === "image") &&
        Subscription.make(
          "image-drawings",
          Stream.unwrap(ImageLightbox.useSync((lightbox) => lightbox.edited)).pipe(
            Stream.map((edited) => ComposerMessage.SavedImageDrawing(edited)),
          ),
        ),
      props.threadId !== undefined &&
        Subscription.make("citation-deliveries", props.threadId, (threadId) =>
          Stream.unwrap(
            Effect.map(PreviewComposerInbox, (inbox) =>
              inbox
                .receiveCitation(threadId)
                .pipe(Stream.map((citation) => ComposerMessage.ReceivedCitation({ citation }))),
            ),
          ),
        ),
      storageKeyOf(props) !== null &&
        Subscription.make("review-comment-deliveries", storageKeyOf(props) ?? "", (key) =>
          Stream.unwrap(
            Effect.map(ReviewCommentInbox, (inbox) =>
              inbox.receive(key).pipe(
                Stream.map((delivery) =>
                  delivery._tag === "Add"
                    ? ComposerMessage.ReceivedReviewComment({ comment: delivery.comment })
                    : delivery._tag === "Handoff"
                      ? ComposerMessage.ReceivedHandoff({ handoff: delivery.handoff })
                      : delivery._tag === "Relocate"
                        ? ComposerMessage.ReceivedReviewCommentMoves({
                            comments: delivery.comments,
                          })
                        : ComposerMessage.ReceivedReviewCommentRemoval({ id: delivery.id }),
                ),
              ),
            ),
          ),
        ),
      props.threadId !== undefined &&
        Subscription.make("terminal-deliveries", props.threadId, (threadId) =>
          Stream.unwrap(
            Effect.map(PreviewComposerInbox, (inbox) =>
              inbox
                .receiveTerminal(threadId)
                .pipe(Stream.map((record) => ComposerMessage.ReceivedTerminalContext({ record }))),
            ),
          ),
        ),
      ...(props.previewFiles === undefined
        ? []
        : previewFileSubscriptions(props.previewFiles, previewFileTarget(stored, props))),
      // apps/web reads the composer for every chat shortcut, and the chat's panels for the
      // composer's: each side publishes its part under the chat's scope.
      ...(onScreen ? shortcutScopeSubscriptions(props, composerShortcutValues(model, props)) : []),
    ];
  },
  view: (h, stored) => {
    // Kept-alive background threads retain Composer's model/draft but skip TipTap + toolbar DOM.
    if (h.props.onScreen === false) return h.div.attr("data-composer-hidden", "");
    const model = withData(stored, h.queries, h.props);
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const menu = menuStateOf(model, props, h.queries, m);
    const question = openQuestion(model, props);
    // apps/web: while the agent asks, the prompt holds the answer and the thread's draft waits.
    const promptText = question === null ? model.draft : question.customAnswer;
    // apps/web: the draft stays readable and editable while it records; the level floats above
    // the composer.
    const levelFloats =
      model.voiceTarget === "prompt" &&
      (model.voice === "recording" || model.voice === "transcribing");
    const menuOpen = isComposerMenuShown(menu.trigger, menu.items.length) && model.panel === "none";
    const catalogProvider = providerForCwd(
      findCatalogProvider(model.catalog, props.provider),
      props.cwd,
    );
    const hasContent = model.draft.trim().length > 0 || model.attachments.length > 0;
    const pullRequestCard = pullRequestCardOf(model.pullRequestCard, h.reads.reviewComments);
    const threadCard =
      model.threadCard == null
        ? null
        : (threadMentionRecords(
            model.threadMentions,
            props.environmentId,
            Option.getOrNull(AsyncResult.value(h.queries.environments)),
          ).find((record) => record.contextId === model.threadCard?.contextId) ?? null);
    const contextDetails =
      model.contextDetails === null
        ? null
        : contextDetailsOf(model, h.reads.reviewComments, model.contextDetails.contextId);
    // apps/web's isComposerCollapsedMobile: a question, an open panel or popover, or a multi-line
    // prompt keeps it open.
    const pendingKeys = h.reads.pendingKeys;
    const keysBlock = pendingKeysBlockReason(pendingKeys, model.draft);
    const resting =
      model.mobileViewport &&
      pendingKeys.length === 0 &&
      props.forceExpandedOnMobile !== true &&
      !model.composerFocused &&
      !promptText.includes("\n") &&
      props.pendingQuestion == null &&
      (model.panel === "none" || RESTING_CONTROL_PANELS.has(model.panel)) &&
      model.citationComment === null &&
      model.previewing === null;
    const promptLabel = m(promptLabelOf(props.threadTitle));
    const suggestion =
      question === null &&
      model.suggestion !== null &&
      model.draft.length === 0 &&
      !props.isRunning &&
      !h.reads.dismissedPromptSuggestions.includes(
        promptSuggestionKey(props.environmentId, props.threadId, model.suggestion),
      )
        ? model.suggestion
        : null;

    /** The send a key press asks for, by the keymap and the send shortcut. */
    const sendKeyMessage = (p: Html.KeyPayload): ComposerMessage | undefined => {
      const modKey = p.meta || p.ctrl;
      if (p.key === "Enter" || p.meta || p.ctrl || p.alt) {
        const command = resolveComposerCommand(p, model, props, true);
        // apps/web: a migrated non-Mac keymap keeps Mod+Enter after Ctrl+Enter, so Ctrl+Enter
        // in an empty composer still sends the first queued message.
        const draftEmpty =
          model.draft.trim().length === 0 &&
          model.attachments.length === 0 &&
          model.pending.length === 0 &&
          model.replacing === null;
        // apps/web sendAndNextChordMeanings: send-and-next shares its default chord with the queue
        // and Send now, and while the thread looks like it means those, the chord stays here.
        const sendsQueuedMessage =
          command === "composer.sendAndNextThread" &&
          resolveShortcutCommand(p, {
            keybindings: model.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
            // The queued row resolves the chord it shows with this same context.
            context: { terminalFocus: false, editableFocus: false },
          }) === "thread.steerQueuedMessage";
        // Send-and-next takes the queue's Mod+Shift+Enter when sending needs a modifier.
        const steers =
          props.hasQueuedMessages === true &&
          (command === "thread.steerQueuedMessage" ||
            sendsQueuedMessage ||
            (draftEmpty &&
              ((command === "composer.sendAlternate" && isPlainCtrlEnter(p)) ||
                (command === "composer.sendAndNextThread" &&
                  (isPlainCtrlEnter(p) ||
                    composerRequiresModifier(model.settings.sendShortcut, model.draft))))));
        if (steers) {
          return p.repeat
            ? ComposerMessage.RepeatedQueueKey()
            : ComposerMessage.PressedShortcut({ command: "thread.steerQueuedMessage" });
        }
        switch (command) {
          // With no queued message, the queue's Ctrl+Enter sends as Enter does.
          case "thread.steerQueuedMessage":
            if (p.key === "Enter" && !p.shift && !p.alt) {
              return ComposerMessage.PressedSendKey({ alternate: false });
            }
            break;
          case "composer.sendAlternate":
            return ComposerMessage.PressedSendKey({ alternate: true });
          case "composer.sendBackground":
            return ComposerMessage.PressedSendKey({ alternate: false, variant: "background" });
          case "composer.sendAndNewThread":
            return ComposerMessage.PressedSendKey({ alternate: false, variant: "newThread" });
          case "composer.sendAndNextThread": {
            const followsUp =
              sendsQueuedMessage ||
              resolveComposerCommand(p, model, { ...props, isRunning: true }, true) ===
                "composer.sendAlternate";
            return followsUp &&
              (props.owesWork === true ||
                (model.followUpDraftKey != null && model.followUpDraftKey === storageKeyOf(props)))
              ? ComposerMessage.PressedSendKey({ alternate: false })
              : ComposerMessage.PressedSendKey({ alternate: false, variant: "next" });
          }
          case "thread.editQueuedMessage":
            if (props.hasQueuedMessages === true) {
              return ComposerMessage.PressedShortcut({ command });
            }
        }
      }
      const intent = sendIntentForKey({
        key: p.key,
        shift: p.shift,
        alt: p.alt,
        mod: modKey,
        running: props.isRunning,
        sendShortcut: model.settings.sendShortcut,
        text: promptText,
      });
      return intent
        ? ComposerMessage.PressedSendKey({ alternate: intent === "alternate" })
        : undefined;
    };

    const keydown = (p: Html.KeyPayload): ComposerMessage | undefined => {
      if (p.composing) return undefined;
      // apps/web: an Enter held on a stash entry keeps repeating into the restored prompt.
      if (model.holdingRestoreKey && p.key === "Enter" && p.repeat) {
        return ComposerMessage.RepeatedRestoreKey();
      }
      const stashKey = stashKeyMessage(p, model);
      if (stashKey !== null) return stashKey;
      const option = questionOptionForKey({ ...p, modal: false }, model, props, true);
      if (option !== null) {
        return p.repeat ? undefined : ComposerMessage.PickedQuestionOption({ value: option });
      }
      const modKey = p.meta || p.ctrl;
      if (menuOpen && menu.items.length > 0) {
        // A modified arrow is the editor's: line and document jumps, or word selection.
        if ((p.key === "ArrowDown" || p.key === "ArrowUp") && !modKey && !p.alt) {
          return ComposerMessage.MovedMenuHighlight({ delta: p.key === "ArrowDown" ? 1 : -1 });
        }
        // apps/web: an Enter that sends only by its modifier sends instead of picking.
        // A modified Tab is a shortcut, not a pick.
        const tab = p.key === "Tab" && !modKey && !p.alt;
        if ((p.key === "Enter" || tab) && !p.shift && menu.highlighted) {
          const send = p.key === "Enter" ? sendKeyMessage(p) : undefined;
          const foreground =
            send?._tag === "PressedSendKey" && !send.alternate && send.variant === undefined;
          if (send === undefined || (foreground && !modKey)) {
            return ComposerMessage.PickedMenuItem({ id: menu.highlighted.id });
          }
        }
      }
      if (p.key === "Escape") {
        if (model.panel !== "none") return ComposerMessage.DismissedPanels();
        if (model.sendAfterUpload && model.uploading > 0) {
          return ComposerMessage.CancelledHeldSend();
        }
        if (menuOpen) return ComposerMessage.DismissedMenu();
        if (suggestion !== null) return ComposerMessage.DismissedPromptSuggestion();
        if (model.usageLimits !== null && !dictating(model) && !modKey && !p.shift && !p.alt) {
          return ComposerMessage.DismissedUsageLimits();
        }
        return undefined;
      }
      if (
        (p.key === "Tab" || p.key === "ArrowRight") &&
        !p.shift &&
        !p.alt &&
        !modKey &&
        !menuOpen &&
        suggestion !== null
      ) {
        return ComposerMessage.AcceptedPromptSuggestion();
      }
      if (model.softwareKeyboard && isSoftwareKeyboardEnter(p)) return undefined;
      const send = sendKeyMessage(p);
      if (send !== undefined) return send;
      const history = props.promptHistory ?? [];
      const browsing =
        model.historyIndex !== null && model.draft === (history[model.historyIndex] ?? "");
      if (
        question === null &&
        (p.key === "ArrowUp" || p.key === "ArrowDown") &&
        !p.shift &&
        !modKey &&
        !p.alt &&
        (history.length > 0 || props.promptHistoryEarlier != null) &&
        (browsing || (p.key === "ArrowUp" && model.draft.length === 0))
      ) {
        return ComposerMessage.PressedHistoryKey({
          direction: p.key === "ArrowUp" ? "back" : "forward",
        });
      }
      if (p.selectionStart === null || p.selectionEnd === null || modKey || p.alt) return undefined;
      if ((p.key === "Backspace" || p.key === "Delete") && p.selectionStart === p.selectionEnd) {
        const removed = atomicReferenceDeletion(promptText, p.selectionStart, p.key);
        return removed === null ? undefined : ComposerMessage.PressedEditKey(removed);
      }
      const edit =
        p.key === "Enter"
          ? editForEnter(promptText, p.selectionStart, p.selectionEnd)
          : p.key === "Tab"
            ? editForTab(promptText, p.selectionStart, p.selectionEnd, p.shift)
            : null;
      return edit ? ComposerMessage.PressedEditKey(edit) : undefined;
    };

    const providers = model.catalog?.providers ?? [];
    // apps/web: the suggestion menu opens above the floating preview player.
    const stack = menuOpen ? "z-30" : "";
    // apps/web's .chat-composer-lane and bottom spacer: 0.75rem and 1rem on phones.
    return h.div
      .attrs(workspaceAreaAttrs("composer", 2))
      .class("px-3 pb-4 pt-2 sm:px-5 sm:pb-5")
      .children(
        h.div
          .class(
            "@container/composer-surface group/composer-surface relative mx-auto w-full max-w-[46rem]",
            SURFACE_VARS,
            stack,
          )
          .children(
            levelFloats && VoiceLevelPill(h, model.voice === "recording"),
            ComposerBannerStack(
              h,
              m,
              composerBannerItems(h, {
                model,
                dismissedProviderStatus: h.reads.dismissedProviderStatus,
                codexCliNotice:
                  model.codexCliNotice !== null &&
                  !codexCliNoticeHidden(
                    h.reads.codexCliDismissals,
                    model.codexCliNotice.environmentId,
                    model.codexCliNotice.instanceId,
                    appClockMs(h.reads.now),
                  )
                    ? model.codexCliNotice
                    : null,
                onThread: props.threadId !== undefined,
                disconnecting: h.isRunning(DisconnectServer),
                extensionStatuses: props.extensionStatuses ?? [],
                autoBalanceUpdatesRunning: h.reads.noticeUpdatesRunning,
                autoBalanceUpdates: visibleUpdateMachines(
                  Option.getOrElse(AsyncResult.value(h.queries.updateMachines), () => []),
                  props.autoBalanceUpdateEnvironments ?? [],
                  {
                    failures: h.reads.dismissedUpdateFailures,
                    mismatches: h.reads.versionMismatchDismissals,
                  },
                ),
                usageLimits: usageLimitsBanner(
                  model,
                  props,
                  h.queries.serverConfig,
                  h.isRunning(RedeemResetCredit),
                ),
                feedback: h.reads.feedback,
                props,
                m,
              }),
              question === null
                ? null
                : ComposerQuestionPanel(h, m, question, {
                    busy: props.answeringQuestion === true,
                    shortcutPrefix: questionShortcutPrefix(model),
                    theme: props.theme ?? "light",
                    cwd: props.cwd,
                  }),
              StashBadge(h, {
                m,
                count: model.stash.length,
                open: model.panel === "stash",
                pulseKey: model.stashPulse,
              }),
              (Option.getOrNull(AsyncResult.value(h.queries.settings))?.readAloud.provider ??
                "off") !== "off"
                ? ReadAloudBar(h, { key: "read-aloud", props: {} })
                : null,
            )?.key("banners"),
            h.div
              .key("surface")
              .attr("data-chat-composer-surface", "true")
              .class(
                SURFACE,
                model.dragActive
                  ? "after:border-dashed after:border-ring"
                  : "after:border-(--chat-composer-contrast-outline)",
              )
              // A sidebar thread drags as a move, so the browser picks the effect each source allows.
              .dropTarget({
                accepts:
                  props.parentTakesFileDrops === true
                    ? [THREAD_DRAG_TYPE, THREADS_DRAG_TYPE]
                    : ["Files", THREAD_DRAG_TYPE, THREADS_DRAG_TYPE],
              })
              .on("drop", ({ files, data }) => {
                if (files.length > 0) return ComposerMessage.DroppedFiles({ files: [...files] });
                const threads = threadsOfDragData(data);
                return threads.length === 0
                  ? ComposerMessage.LeftDropZone()
                  : ComposerMessage.DroppedThreads({ threads: [...threads] });
              })
              .on("dragenter", ComposerMessage.EnteredDropZone())
              .on("dragleave", ComposerMessage.LeftDropZone())
              .on("focusin", ({ within }) =>
                within ? undefined : ComposerMessage.FocusedComposer(),
              )
              .on("focusout", ({ within }) =>
                within ? undefined : ComposerMessage.BlurredComposer(),
              )
              .attr("data-chat-composer-mobile-collapsed", resting ? "true" : undefined)
              .children(
                resting && RestingRow(h, model, props, m, promptText, suggestion),
                // Keyed: the resting row coming and going would otherwise rebuild the prompt editor.
                h.div
                  .key("body")
                  .class("relative px-4 pb-2 pt-3.5 sm:pt-4", resting ? "hidden" : "")
                  .children(
                    model.uploadError &&
                      Alert(h, { variant: "error", size: "sm" })
                        .class("mb-2")
                        .children(m(model.uploadError)),
                    question === null && ReplacedAttachmentRow(h, model, m),
                    question === null
                      ? AttachmentRow(h, model, props, m, h.reads.uploads)
                      : QuestionAttachmentRow(
                          h,
                          model,
                          question,
                          props.answeringQuestion === true,
                          m,
                        ),
                    h.div
                      .class("relative grid text-sm leading-relaxed")
                      // Safari types at the text cursor, not at the focus, so keys pressed as
                      // Settings or Usage opens over the thread would land in the draft.
                      .attr("inert", props.overlaid === true ? "" : undefined)
                      .children(
                        h.div
                          .key(model.settings.richText ? "prompt-rich" : "prompt-plain")
                          .ref(PromptRef)
                          // The editor takes these over once it loads; until then the host is the prompt.
                          .attr("role", "textbox")
                          .attr("aria-multiline", "true")
                          .attr("aria-label", promptLabel)
                          .attr("data-composer-key", composerFocusKey(props))
                          .attr("data-composer-prompt", "true")
                          .attr("tabindex", "-1")
                          .class(
                            "peer col-start-1 row-start-1 font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) [&:not([data-editor-loaded])]:-mx-1 [&:not([data-editor-loaded])]:min-h-[2lh] [&:not([data-editor-loaded])]:max-h-52 [&:not([data-editor-loaded])]:overflow-y-auto [&:not([data-editor-loaded])]:px-1 [&:not([data-editor-loaded])]:whitespace-pre-wrap [&:not([data-editor-loaded])]:outline-none",
                          )
                          .onMount(
                            MountPromptEditor({
                              ...promptEditorArgs(
                                model,
                                props,
                                catalogProvider,
                                h.reads.i18n.locale,
                                {
                                  "aria-label": promptLabel,
                                  "data-composer-key": composerFocusKey(props),
                                  "aria-expanded": menuOpen ? "true" : "false",
                                  "aria-autocomplete": "list",
                                },
                                h.reads.reviewComments,
                                m,
                                Option.getOrNull(AsyncResult.value(h.queries.environments)),
                              ),
                              // Each question's answer is its own text, with its own undo.
                              ...(question === null
                                ? {}
                                : {
                                    draftKey: `${composerFocusKey(props)}:question:${question.pending.requestId}:${question.question.id}`,
                                    value: question.customAnswer,
                                    cursor: question.draft.cursor,
                                    disabled: !answerTyping(question, props),
                                  }),
                            }).pipe(Mount.map(promptEditorMessage)),
                          )
                          .on("focus", ComposerMessage.FocusedPrompt())
                          .on("keydown", keydown, { preventDefault: true }),
                        // The host shows none of the draft until the editor loads; this holds its text
                        // and height meanwhile, so a saved draft is there from the first frame.
                        promptText.length > 0 &&
                          h.div
                            .key("draft-preview")
                            .attr("aria-hidden", "true")
                            .class(
                              "pointer-events-none col-start-1 row-start-1 max-h-52 overflow-hidden whitespace-pre-wrap wrap-break-word font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) leading-relaxed text-foreground peer-data-[editor-loaded]:hidden peer-[:not([data-editor-loaded]):not(:empty)]:hidden",
                            )
                            .children(promptText),
                        // apps/web shows the placeholder only while the draft holds nothing at all.
                        promptText.length === 0 &&
                          model.attachments.length === 0 &&
                          model.pending.length === 0 &&
                          model.reattach.length === 0 &&
                          model.annotations.length === 0 &&
                          h.div
                            .key("placeholder")
                            .attr("aria-hidden", "true")
                            .attr("dir", "auto")
                            .class(
                              "pointer-events-none relative col-start-1 row-start-1 select-none text-start leading-relaxed wrap-break-word text-placeholder peer-[:not([data-editor-loaded]):not(:empty)]:hidden",
                            )
                            .children(
                              question !== null
                                ? m(questionPlaceholder(question))
                                : (suggestion ??
                                    m(props.placeholder ?? DEFAULT_COMPOSER_PLACEHOLDER)),
                              // The placeholder ignores pointer events so clicks reach the editor; only
                              // this hint opts back in.
                              suggestion !== null &&
                                h.button
                                  .attr("type", "button")
                                  .attr("tabindex", "-1")
                                  .attr("aria-label", m(msg("Use suggested prompt")))
                                  .class(
                                    "pointer-events-auto relative ms-2 inline-flex cursor-pointer rounded align-[1px] pointer-coarse:after:absolute pointer-coarse:after:left-1/2 pointer-coarse:after:top-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2 [&:hover_kbd]:text-foreground",
                                  )
                                  .on("pointerdown", () => undefined, { preventDefault: "always" })
                                  .onMount(TypeIntoPromptFromHint({}))
                                  // A mouse click here is usually aimed at the editor; inserting an
                                  // agent-facing reply stays a deliberate Tab or tap.
                                  .on("click", ({ pointerType }) =>
                                    pointerType === "mouse" && !model.coarsePointer
                                      ? ComposerMessage.PressedRestingPrompt()
                                      : ComposerMessage.AcceptedPromptSuggestion(),
                                  )
                                  .children(
                                    h.span
                                      .class("pointer-coarse:hidden")
                                      .children(
                                        Kbd(h, { variant: "outline" })
                                          .attr("dir", "ltr")
                                          .children("⇥ Tab"),
                                      ),
                                    h.span
                                      .attr("aria-hidden", "true")
                                      .class(
                                        "hidden h-5 items-center justify-center rounded-full border border-foreground/15 px-1.5 text-muted-foreground pointer-coarse:inline-flex",
                                      )
                                      .children(LucideIcon(h, ArrowRight, { size: 14 })),
                                  ),
                            ),
                      ),
                    pendingKeys.length > 0 &&
                      PendingKeyChips(h, pendingKeys, model.draft, model.securingKeys),
                    model.codeLanguagePicker != null &&
                      h.span
                        .key("code-language-picker")
                        .class("contents")
                        .children(CodeLanguagePickerPopover(h, m, model.codeLanguagePicker)),
                    contextDetails !== null &&
                      model.contextDetails !== null &&
                      h.span
                        .key("context-details")
                        .class("contents")
                        .children(
                          ContextDetailsPopover(
                            h,
                            m,
                            model.contextDetails.anchorId,
                            contextDetails,
                            composerTheme(props),
                          ),
                        ),
                    threadCard !== null &&
                      model.threadCard != null &&
                      LazyThreadChipCard(h, {
                        key: `thread-card:${model.threadCard.anchorId}`,
                        props: {
                          environmentId: threadCard.thread.environmentId,
                          threadId: threadCard.thread.threadId,
                          title: threadCard.thread.title,
                          anchorId: model.threadCard.anchorId,
                          unreadable: threadCard.thread.unreadable,
                        },
                        onEmit: () => ComposerMessage.LeftThreadChip(),
                      }),
                    pullRequestCard !== null &&
                      LazyPullRequestLinkCard(h, {
                        key: `pull-request-card:${pullRequestCard.anchorId}`,
                        props: {
                          url: pullRequestCard.details.url,
                          anchorId: pullRequestCard.anchorId,
                          environmentId: props.environmentId,
                          ...(props.threadId ? { threadId: props.threadId } : {}),
                          ...(props.projectId ? { projectId: props.projectId } : {}),
                          details: pullRequestCard.details,
                        },
                        onEmit: (event) => {
                          switch (event._tag) {
                            case "EnteredCard":
                              return ComposerMessage.EnteredPullRequestCard();
                            case "LeftCard":
                              return ComposerMessage.LeftPullRequestCard();
                            case "RequestedClose":
                              return ComposerMessage.ClosedPullRequestCard();
                          }
                        },
                      }),
                    model.citationComment !== null &&
                      model.citationAnchor === model.citationComment.start &&
                      h.span
                        .key("citation-comment")
                        .class("contents")
                        .children(
                          CitationCommentPopover(
                            h,
                            m,
                            model.citationComment,
                            citationAt(model.draft, model.citationComment.start)?.citation ?? null,
                            storageKeyOf(props),
                            {
                              voice: model.voice,
                              error: model.voiceError,
                              dictatingHere: model.voiceTarget === "comment",
                              noDestination: model.voiceNoDestination,
                              busyElsewhere: model.voiceBusyElsewhere,
                              draftHadText: model.voiceDraftHadText,
                              finishShortcut: DICTATION_SHORTCUT,
                            },
                          ),
                        ),
                  ),
                // One tooltip group for the footer's controls, as apps/web's shared tooltip. The
                // resting row has its own Send, so the footer keeps only its controls there; a
                // recording keeps the whole footer for its pill.
                h.lazy(
                  ComposerFooter,
                  props,
                  m,
                  // apps/web: Send stays live while the prompt's dictation can still fill it.
                  hasContent ||
                    (dictating(model) &&
                      model.voiceTarget === "prompt" &&
                      model.voiceQuestion === null),
                  lostFiles(model).length,
                  question === null ? -1 : question.draft.index,
                  question !== null && question.isLast,
                  question !== null &&
                    question.pending.canRespond &&
                    (question.isLast ? question.answers !== null : question.canAdvance),
                  question !== null && answerTyping(question, props),
                  question !== null && questionTakesFiles(model.catalog, question),
                  isClaudeUltrathinkPrompt(model.draft),
                  resting && !voiceShown(model),
                  Option.getOrElse(AsyncResult.value(h.queries.runtimeModeLimits), () => NO_LIMITS),
                  keysBlock,
                  h.reads.pendingKeys.length,
                  keysBlock === DUPLICATE_KEYS_BLOCK ||
                    !secretPasteOf(props).store ||
                    model.securingKeys,
                  secretPasteOf(props).store && question === null,
                  ...footerInputs(model),
                ),
              ),
            AttachmentPreviewDialog(h, model, props, m),
            model.addingSecret !== null &&
              model.addingSecret.owner === pendingKeysOwner(props) &&
              AddSecretDialog(h, {
                key: "add-secret",
                props: {
                  environmentId: props.environmentId,
                  takenNames: model.addingSecret.takenNames,
                },
                onEmit: (event) =>
                  event._tag === "Added"
                    ? ComposerMessage.AddedSecret({ name: event.name, secret: event.secret })
                    : ComposerMessage.ClosedAddSecret(),
              }),
            model.voiceSetup?.open === true &&
              VoiceSetupDialog(h, {
                setup: model.voiceSetup,
                m,
                locale: h.reads.i18n.locale ?? "en",
                microphones: model.settings.microphones,
              }),
            !menuOpen &&
              model.panel === "stash" &&
              StashDrawer(h, {
                m,
                entries: model.stash,
                mod: MOD_LABEL,
                highlighted: highlightedStash(model)?.id ?? null,
                models: modelMentionSources(model.catalog),
              }).key("stash"),
            menuOpen &&
              SuggestionDrawer(h, {
                m,
                label: m(listboxLabelOf(menu.trigger?.kind)),
                items: menu.items,
                index: menu.index,
                hovered: model.menuHovered,
                empty: menu.pending
                  ? menu.trigger?.kind === "pull-request"
                    ? m(msg("Finding pull request..."))
                    : menu.trigger?.kind === "skill" || menu.trigger?.kind === "slash-command"
                      ? m(msg("Searching workspace skills..."))
                      : m(msg("Searching workspace files..."))
                  : menuEmptyState(menu.trigger, m, menu.pullRequestProblem),
                providers,
              })
                .key("menu")
                .onMount(
                  DismissOnOutsidePointer({}).pipe(
                    Mount.map(() => ComposerMessage.DismissedMenu()),
                  ),
                ),
          ),
      );
  },
});

export const Composer = ComposerNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      LiveUpdateMachines.layer,
      SearchFiles.layer,
      SearchThreads.layer,
      ListMentionablePullRequests.layer,
      UploadFile.layer,
      ReleaseUpload.layer,
      TakeBackQuestionUploads.layer,
      RestoreHeldUploads.layer,
      ReadMovedUploads.layer,
      ForgetUploads.layer,
      ReadDraftImage.layer,
      ReadSkillText.layer,
      StorePendingKeys.layer,
      LoadComposerState.layer,
      PersistDraft.layer,
      SaveStash.layer,
      RemoveStash.layer,
      UpdateLimitRecovery.layer,
      CheckCodexFeedback.layer,
      UploadCodexFeedback.layer,
      CopyFeedbackId.layer,
      RefreshProviderStatus.layer,
      OpenWelcomeSetup.layer,
      RunProjectCloneAction.layer,
      SendPrompt.layer,
      SendQueuedMessage.layer,
      StartSideChat.layer,
      AskForgetSideChatAttempt.layer,
      StartVoice.layer,
      PrewarmDictation.layer,
      OpenVoiceDestinationSettings.layer,
      StopVoice.layer,
      StartRawVoice.layer,
      StopRawVoice.layer,
      DeclineRawAudio.layer,
      RetryVoice.layer,
      CancelVoice.layer,
      DropVoiceJob.layer,
      SettleVoiceJob.layer,
      CleanUpVoice.layer,
      LoadVoiceSetup.layer,
      DownloadVoiceModel.layer,
      CancelVoiceModelDownload.layer,
      ListVoiceMicrophones.layer,
      PreferMicrophone.layer,
      ToggleFavorite.layer,
      RetryConnection.layer,
      ReloadPage.layer,
      DisconnectServer.layer,
      ResolveComposerDrop.layer,
      CheckFolderPicking.layer,
      PickComposerFolder.layer,
      ResolveLocalFilePaths.layer,
      PlayUploadedVideo.layer,
      ShowUploadedDraftImages.layer,
      ResolveDroppedThreads.layer,
      ImportDroppedThread.layer,
      PreparePastedContext.layer,
      CheckStashThreadMentions.layer,
      ImportPastedAttachment.layer,
      LiveClientSettings.layer,
      LiveComposerCatalog.layer,
      GetProviderRuntimeModeLimits.layer,
      LiveComposerNotices.layer,
      LiveMentionableEnvironments.layer,
      LiveServerConfig.layer,
      ReadUsageLimitsClock.layer,
      ReadUsageLimitsGrant.layer,
      RedeemResetCredit.layer,
    ),
  ),
);

const NO_MODEL_SOURCES: ReadonlySet<string> = new Set();
const modelSourceSets = new WeakMap<ComposerCatalog, ReadonlySet<string>>();

/** apps/web's modelMentionKeysAtom: each listed model as its mention source, `model:<instance>/<slug>`. */
function modelMentionSources(catalog: ComposerCatalog | null): ReadonlySet<string> {
  if (catalog === null) return NO_MODEL_SOURCES;
  const held = modelSourceSets.get(catalog);
  if (held !== undefined) return held;
  const sources = new Set(
    catalog.providers.flatMap((provider) =>
      provider.models.map((option) => formatComposerModelMention(provider.instanceId, option.slug)),
    ),
  );
  modelSourceSets.set(catalog, sources);
  return sources;
}
