import { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { ChatAttachmentId, SnapShotSource } from "@t3tools/contracts/chatAttachment";
import { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  PreviewAnnotationContextRecord,
  ResponseContextRecord,
  TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import { VoiceMicrophoneEntry } from "@t3tools/contracts/settings";
import { MarkedText } from "@t3tools/client-runtime/errors";
import { CodexCliNoticeDismissals } from "@t3tools/client-runtime/codex-cli-switch";
import * as UiAtom from "effect/ui/UiAtom";
import * as UiSchema from "effect/ui/UiSchema";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import {
  PendingQuestion,
  ProjectFileEntry,
  ProviderModelOption,
  QuestionAnswers,
  QuestionAttachments,
  UploadedAttachment,
} from "../../model.ts";
import { HeldSendFailure } from "./heldSends.ts";
import { ReturnedQuestion, SavedQuestionFile } from "./questionDrafts.ts";
import { AddedSecret } from "./AddSecretDialog.ts";
import { PendingKey } from "./pendingKeys.ts";
import { DraftId } from "../../routes.ts";
import { QuestionDraft } from "../../domain/composer/pendingQuestion.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { PullRequestHandoff } from "../pullRequest/pullRequestHandoff.ts";
import { ResetCreditChoiceView } from "../../domain/usage/usageModel.ts";
import { ArtifactTemplate } from "../../lib/markdown/codexDirectives.ts";
import { storedAtom } from "../../lib/storage.ts";
import {
  CitedContextRecord,
  ComposerCatalog,
  DraftContext,
  ComposerEnvironmentNotices,
  ComposerSettings,
  DispatchModeValue,
  LimitRecoveryNotice,
  ProjectCloneNotice,
  ProviderStatusNotice,
  CodexCliNoticeTarget,
  ModelFavorite,
  ModelOptionSelection,
  PickerTab,
  ProjectMention,
  RuntimeModeValue,
  SideChatAttempt,
  StashEntry,
  StoredDraft,
  StoredDraftFile,
  ThreadMention,
  ThreadSearchResult,
} from "../../domain/composer/composerSchemas.ts";

/** A sent message's file put back in the draft, and the context ids its old copy had. */
export const RestoredFile = Schema.Struct({
  file: Schema.instanceOf(File),
  replaces: Schema.Array(Schema.String),
  /** The preview annotation whose screenshot this is, by its context id. */
  annotation: Schema.optional(Schema.String),
});
export type RestoredFile = typeof RestoredFile.Type;

/** What a parent asks of the composer. */
export const ComposerAsk = UiSchema.TaggedEnum({
  /**
   * Append `text`, or with `thread` link that thread as a picked `@` mention does. `attachments`
   * come back with a prompt whose send was called off; `restore` puts back a sent message's files,
   * each standing in for the references its old copy had in `text`.
   */
  Insert: {
    text: Schema.String,
    thread: Schema.optional(ThreadMention),
    attachments: Schema.optional(Schema.Array(UploadedAttachment)),
    restore: Schema.optional(Schema.Array(RestoredFile)),
    /** A sent message's terminal excerpts and diff comments, back under the chips in `text`. */
    context: Schema.optional(Schema.Array(CitedContextRecord)),
    /** The response a rewound message replied to; a reply the draft already has wins. */
    replyTo: Schema.optional(ResponseContextRecord),
  },
  /**
   * Load `text` to replace something, such as a queued message; sending emits `SubmittedReplacement`.
   * `attachments` are the message's own, which the edit can drop; without them the edit is text only.
   */
  Replace: {
    id: Schema.String,
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(UploadedAttachment)),
    previews: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /** The message's excerpts, comments, page notes and thread mentions, as editable chips. */
    annotations: Schema.optional(Schema.Array(CitedContextRecord)),
    threadMentions: Schema.optional(Schema.Array(ThreadMention)),
    /** The response the message replies to, above the composer while it is edited. */
    replyTo: Schema.optional(ResponseContextRecord),
  },
  /** apps/web's rewind checks: whether the draft has room for `count` more attachments now. */
  CheckRoom: { count: Schema.Number },
  /**
   * Cancel a queued-message edit loaded with `Replace`, as the queue's inline Cancel does: the
   * set-aside draft comes back and the composer emits `CancelledReplacement`.
   */
  CancelReplacement: {},
  /** Hand focus back to the prompt. */
  Focus: {},
  /** apps/web's stop shortcut: Stop as if pressed, so it shows Stopping the same way. */
  Stop: {},
  /**
   * apps/web insertArtifactTemplate: the template's prompt at the draft's end, unless the draft
   * already ends with it, and focus in the prompt.
   */
  UseArtifactTemplate: { template: ArtifactTemplate },
  /**
   * `/fork` found its reply: take the command out of the draft, unless the draft changed since
   * `RequestedFork`, and answer `ConfirmedFork` so the thread forks.
   */
  ConsumeFork: {
    expected: Schema.String,
    rangeStart: Schema.Number,
    rangeEnd: Schema.Number,
    sourceThreadId: ThreadId,
    runId: RunId,
  },
  /** Files dropped on the chat around the composer, attached as a drop on it would be. */
  Attach: { files: Schema.Array(Schema.instanceOf(File)) },
  /** apps/web's pasteTextAtEnd: a paste made with focus outside the prompt, added at its end. */
  PasteAtEnd: { text: Schema.String, asText: Schema.Boolean },
  /**
   * apps/web's placeLinkedPrompt: a prompt from a link replaces an empty draft (or one equal to
   * it); otherwise a toast offers "Replace draft". `hiddenCharacters` were stripped from it and
   * warn. `replace` is that toast's action, sent back by the owner of the Toast provider: place
   * the prompt without asking or warning again.
   */
  PlacePrompt: {
    text: Schema.String,
    hiddenCharacters: Schema.Number,
    replace: Schema.optional(Schema.Boolean),
  },
  /** A linked prompt could not be read; the draft stays as it is. */
  LinkedPromptFailed: { message: Schema.String },
  /**
   * apps/web's sendAppMessage: `text` sent as a user message queued after the active turn, on the
   * thread's model, as an MCP app's message. The draft is left alone.
   */
  SendQueued: { text: Schema.String },
  /**
   * apps/web's sendStandaloneCommand: `text` (such as `/goal resume`) sent as its own turn on the
   * composer's picked model, options and permission mode, shown as sent at once; the draft is
   * left alone. A failure reads `failureMessage`.
   */
  SendCommand: { text: Schema.String, failureMessage: Schema.String },
  /**
   * apps/web's replyToResponse: the next message replies to this response, named in a banner and
   * sent as a response context record. Refused, with a toast, while a question is open.
   */
  ReplyTo: {
    citation: AssistantCitation,
    itemId: TurnItemId,
    /** The subagents whose results the response reported on. */
    subagents: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        title: Schema.String,
        environmentId: Schema.optional(EnvironmentId),
      }),
    ),
  },
});
export type ComposerAsk = typeof ComposerAsk.Type;

/** A pending ask; `seq` tells two asks apart and names the one `HandledRequest` answers. */
export const ComposerRequest = Schema.Struct({ seq: Schema.Number, ask: ComposerAsk });
export type ComposerRequest = typeof ComposerRequest.Type;

export const ComposerProps = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  /**
   * The machine whose keymap the app's shortcuts follow, as apps/web's
   * primaryServerKeybindingsAtom; `environmentId` when omitted.
   */
  homeEnvironmentId: Schema.optional(EnvironmentId),
  /** The thread's title, which names the prompt for screen readers as focus lands on it. */
  threadTitle: Schema.optional(Schema.String),
  /**
   * False while the thread it belongs to stays mounted but hidden: it takes no document keys and
   * stops dictating. Shown when omitted.
   */
  onScreen: Schema.optional(Schema.Boolean),
  /** True while Settings or Usage is open over the thread it belongs to; its prompt is inert. */
  overlaid: Schema.optional(Schema.Boolean),
  /**
   * apps/web's lockedProvider: the started thread's provider instance when it can't switch
   * providers (no handoff); the model picker keeps to it and says why other models can't be used.
   */
  lockedProviderInstance: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  /** apps/web's providerSwitchAwaitsWorktree: the lock lifts once the worktree is set up. */
  providerSwitchAwaitsWorktree: Schema.optional(Schema.Boolean),
  /** apps/web's forceExpandedOnMobile: the composer never rests as one row on a phone. */
  forceExpandedOnMobile: Schema.optional(Schema.Boolean),
  /** The thread's environment; side chats open there. */
  environmentId: EnvironmentId,
  cwd: Schema.String,
  isRunning: Schema.Boolean,
  isSending: Schema.Boolean,
  provider: ProviderInstanceId,
  model: Schema.String,
  /** The thread's saved options for `model`, such as its reasoning effort, until the user picks others. */
  modelSelectionOptions: Schema.optional(Schema.Array(ModelOptionSelection)),
  interactionMode: Schema.String,
  modelOptions: Schema.Array(ProviderModelOption),
  /** The app's appearance, for a staged file's preview and the question's markdown. */
  theme: Schema.optional(Schema.Literals(["dark", "light"])),
  /** Shows the permissions control; with a `threadId` the composer applies changes itself. */
  runtimeMode: Schema.optional(Schema.String),
  /** Draft storage key when there is no `threadId`, such as a new-thread draft. */
  draftKey: Schema.optional(Schema.String),
  /** Set by a side chat pane: this composer owns the presses made in that pane, not the main chat's. */
  sideChat: Schema.optional(Schema.Boolean),
  /** A side chat's composer takes desktop captures while its pane has focus, as apps/web's. */
  takesSnapShots: Schema.optional(Schema.Boolean),
  placeholder: Schema.optional(Schema.String),
  autoFocus: Schema.optional(Schema.Boolean),
  /** Why sending is blocked, shown in place of the send action. */
  sendDisabledReason: Schema.optional(Schema.String),
  /**
   * The server keeps pasted API keys in files (`pastedSecretFiles`): a paste holding one waits as
   * a chip to be secured. Only with `previewFiles.operate` and a thread to keep them for.
   */
  storesPastedSecrets: Schema.optional(Schema.Boolean),
  /**
   * With a `threadId`, the composer dispatches sends itself (provider options, queue or steer,
   * fresh sessions, side chats, compaction) instead of emitting `SubmittedPrompt`.
   */
  sendsDirectly: Schema.optional(Schema.Boolean),
  /** Earlier user prompts in this thread, oldest first, recalled with ArrowUp in an empty prompt. */
  promptHistory: Schema.optional(Schema.Array(Schema.String)),
  /** The threads each `promptHistory` entry links, by index, so a recalled prompt keeps its chips. */
  promptHistoryMentions: Schema.optional(Schema.Array(Schema.Array(ThreadMention))),
  /**
   * Names the older page holding earlier prompts while one remains. ArrowUp past the oldest prompt
   * emits `RequestedEarlierPrompts`, and recall continues once this changes.
   */
  promptHistoryEarlier: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The parent's pending ask: insert text or a thread mention, load a replacement, or focus the
   * prompt. The composer acts once and emits `HandledRequest` with its `seq`, so the parent clears
   * it and a remounted composer finds nothing to repeat.
   */
  request: Schema.optional(Schema.NullOr(ComposerRequest)),
  /** Why `/side` cannot start a side chat here, such as inside one; shown in its menu row. */
  sideChatDisabledReason: Schema.optional(Schema.String),
  /**
   * `/fork` runs here rather than sending as text: true while the thread has a reply to fork,
   * false where it says it cannot. Omitted while a question, approval or queued edit owns the draft.
   */
  fork: Schema.optional(Schema.Boolean),
  /** Narrows `#` pull request mentions to this project. */
  projectId: Schema.optional(ProjectId),
  /** The thread's linked pull requests, which the `#` menu lists first. */
  threadPullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  /** The new-thread strip names permissions, so the footer chip stays hidden. */
  permissionsInStrip: Schema.optional(Schema.Boolean),
  /**
   * Several picked models (new threads only): shift-click adds one, and the trigger names them.
   * Keys are `modelKey(provider, model)`, the primary first.
   */
  selectedModels: Schema.optional(Schema.Array(Schema.String)),
  /** The thread has queued messages, so Alt+ArrowUp and Mod+Shift+Enter act on them. */
  hasQueuedMessages: Schema.optional(Schema.Boolean),
  /** Queued messages, or background work the thread waits on: send-and-next's chord stays here. */
  owesWork: Schema.optional(Schema.Boolean),
  /** History the next send would summarize first; offers the Compact / Keep toggle. */
  compactBeforeSendTokens: Schema.optional(Schema.Number),
  /**
   * The chat around the composer takes file drops and asks it to attach them, as apps/web's chat
   * canvas: the composer then takes only thread drags, and the chat's overlay stays up over it.
   */
  parentTakesFileDrops: Schema.optional(Schema.Boolean),
  /**
   * apps/web's Add to chat for previewed files: the thread whose previews hand files to this
   * composer, whether they offer it (canAttachPreviewFile), whether the session may still operate
   * the thread, and whether the composer is the shown thread's (composerBelongsToThread).
   */
  /**
   * The chat whose shortcut context this composer shares with its panels and thread keys:
   * `threadId` unless set, as a draft's composer has none.
   */
  shortcutScope: Schema.optional(Schema.String),
  /**
   * The chat's own part of the shortcut context (its terminal drawer and right panel), for a chat
   * with no thread view to publish it: a draft.
   */
  chatShortcuts: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  previewFiles: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      offered: Schema.Boolean,
      operate: Schema.Boolean,
      ready: Schema.Boolean,
    }),
  ),
  /**
   * apps/web's pending user input: the agent's oldest open question, asked above the prompt and
   * answered from it. Sending submits it, emitting `AnsweredQuestion`.
   */
  pendingQuestion: Schema.optional(Schema.NullOr(PendingQuestion)),
  /** An approval waits on the user, so apps/web holds back the Codex CLI notice. */
  awaitsApproval: Schema.optional(Schema.Boolean),
  /** The answer, or a dismissal, is on its way. */
  answeringQuestion: Schema.optional(Schema.Boolean),
  /** apps/web's isRevertingCheckpoint: a rewind is running, so no files are taken. */
  rewinding: Schema.optional(Schema.Boolean),
  /**
   * apps/web's extensionStatusBannerItem: the texts of the selected provider's live session
   * extension statuses (client-runtime deriveProviderExtensionStatuses), shown as one banner.
   */
  extensionStatuses: Schema.optional(Schema.Array(Schema.String)),
  /**
   * apps/web's canResume (already false for a missing workspace): the thread stopped and can go
   * on. An empty draft then offers "Resume thread", and pressing it emits `RequestedResume`.
   */
  canResume: Schema.optional(Schema.Boolean),
  /**
   * apps/web's autoUpdateEnvironments: while load balancing picks a new thread's machine, the
   * project's machines whose server updates the composer's notice covers.
   */
  autoBalanceUpdateEnvironments: Schema.optional(Schema.Array(EnvironmentId)),
  /**
   * apps/web's modelFallbackBannerItem, for a draft started on a fallback model because the
   * default provider is out of usage. `key` names the fallback window a dismissal hides.
   */
  modelFallback: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        key: Schema.String,
        fallbackModelName: Schema.String,
        defaultProviderName: Schema.String,
        defaultModelName: Schema.String,
        /** ISO time the default provider's usage resets, when known. */
        resetsAt: Schema.NullOr(Schema.String),
        defaultProvider: ProviderInstanceId,
        defaultModel: Schema.String,
      }),
    ),
  ),
  /**
   * apps/web's branchMismatchBannerItem: the local checkout is on another branch than the thread
   * last ran on, and the user has not dismissed it (`key`) this session. As apps/web's
   * shouldShowBranchMismatchBanner, it shows once the draft has content, or while `revealed`.
   */
  branchMismatch: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        key: Schema.String,
        threadBranch: Schema.String,
        currentBranch: Schema.String,
        restoreDisabled: Schema.Boolean,
        restoring: Schema.Boolean,
        /** It showed for this mismatch already, so an emptied draft keeps it. */
        revealed: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  /**
   * apps/web's useThreadHandoffBannerItem: `adopt` for a thread moved here over a limited link
   * (`origin` names where from), else the move's state toward `machine`. A failed move the user
   * dismissed is not passed.
   */
  handoff: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        state: Schema.Literals(["adopt", "pending", "departing", "departed", "failed"]),
        handoffId: Schema.String,
        machine: Schema.String,
        origin: Schema.String,
        error: Schema.NullOr(Schema.String),
        /** canMoveThreadsAtom: Keep it here and Try again are offered. */
        canMove: Schema.Boolean,
        /** The adopt command's permission. */
        canAdopt: Schema.Boolean,
        /** A cancel or adopt is on its way, which disables its button. */
        busy: Schema.Boolean,
      }),
    ),
  ),
  /**
   * apps/web's managed-runtime-mode banner, by permission mode: why the policy blocks it, and the
   * mode "Switch to {mode}" picks, when there is one. The banner reads the composer's own mode.
   */
  runtimeModeDenials: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ title: Schema.String, fallback: Schema.NullOr(RuntimeModeValue) }),
    ),
  ),
  /**
   * apps/web localCheckoutBranchMismatch: the branch the project folder has checked out, when it
   * is not the thread's (dismissed notice or not). The next send saves it as the thread's.
   */
  checkoutBranch: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ComposerProps = typeof ComposerProps.Type;

/** `overflow` is the narrow footer's "More composer controls" menu, holding permissions. */
export const ComposerPanel = Schema.Literals([
  "none",
  "model",
  "runtime",
  "overflow",
  "stash",
  "attach",
]);
export type ComposerPanel = typeof ComposerPanel.Type;

/** apps/web's dictation phases; `cleaning` is transcript cleanup, which the user can skip. */
export const VoiceState = Schema.Literals([
  "unavailable",
  "idle",
  "starting",
  "recording",
  "transcribing",
  "cleaning",
  /** The last dictation failed; its error pill offers Record again, or Retry with the recording kept. */
  "failed",
]);
export type VoiceState = typeof VoiceState.Type;

/** client-runtime's VoiceInputErrorCode values web-effect's dictation reports. */
export const VoiceErrorCode = Schema.Literals([
  "microphone-blocked",
  "microphone-missing",
  "start-failed",
  "language-unsupported",
  "unavailable",
  "transcription-failed",
  "no-speech",
  "microphone-failed",
  "microphone-disconnected",
]);
export type VoiceErrorCode = typeof VoiceErrorCode.Type;

/** apps/web's voice error state: the failure, its label, and the recording a Retry transcribes. */
export const VoiceError = Schema.Struct({
  /** A `msg` key, resolved in the language on screen. */
  message: Schema.String,
  code: Schema.NullOr(VoiceErrorCode),
  recording: Schema.NullOr(Schema.String),
});
export type VoiceError = typeof VoiceError.Type;

/** The field of the draft a dictation fills: its prompt, a quote's comment, or a question's answer. */
export const VoiceTarget = Schema.Union([
  Schema.TaggedStruct("Prompt", {}),
  Schema.TaggedStruct("Comment", { start: Schema.Number }),
  Schema.TaggedStruct("Question", { requestId: RuntimeRequestId, questionId: Schema.String }),
]);
export type VoiceTarget = typeof VoiceTarget.Type;

/** The model apps/web's first-run voice setup offers to download. */
export const VoiceSetupModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  size: Schema.Number,
  downloaded: Schema.NullOr(Schema.Number),
  verifying: Schema.Boolean,
  recommended: Schema.Boolean,
});
export type VoiceSetupModel = typeof VoiceSetupModel.Type;

/** apps/web's VoiceInputSetup: download a speech model, then pick a microphone. */
export const VoiceSetup = Schema.Struct({
  /** Closed while its model downloads, the setup stays; starting voice shows it again. */
  open: Schema.Boolean,
  /**
   * apps/web's inline setup: on this computer the recommended model downloads straight away and
   * reports beside the mic; a failure opens the dialog.
   */
  inline: Schema.Boolean,
  step: Schema.Literals(["model", "microphone"]),
  /** The environment's selected model and benchmark tier, which the offer starts from. */
  modelId: Schema.String,
  benchmarkTier: SpeechBenchmarkTier,
  model: Schema.NullOr(VoiceSetupModel),
  /** The language the offered model was chosen for. */
  language: Schema.NullOr(Schema.String),
  downloading: Schema.Boolean,
  catalogFailed: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  microphones: Schema.Array(Schema.Struct({ deviceId: Schema.String, label: Schema.String })),
});
export type VoiceSetup = typeof VoiceSetup.Type;

/**
 * apps/web's staged attachment: its tile shows from the pick, with its upload's state, and a
 * failed one stays with Retry. An upload that finishes waits here for the ones picked before it,
 * so the draft takes them in pick order.
 */
export const PendingAttachment = Schema.Struct({
  id: Schema.String,
  file: Schema.instanceOf(File),
  type: Schema.Literals(["image", "file"]),
  status: Schema.Literals(["uploading", "failed"]),
  error: Schema.NullOr(Schema.String),
  uploaded: Schema.NullOr(UploadedAttachment),
  previewUrl: Schema.NullOr(Schema.String),
  dedupKey: Schema.NullOr(Schema.String),
  /** Whether it lands with a reference at the caret, as apps/web's inline chips. */
  inlineChip: Schema.Boolean,
  /** A long paste attached as a file, which a toast names when it lands. */
  pastedText: Schema.Boolean,
  /** The preview annotation whose screenshot this is: it travels hidden, with the annotation. */
  annotation: Schema.NullOr(Schema.String),
  /** References already in the draft that this file takes over when it lands, as a rewind's. */
  replaces: Schema.Array(Schema.String),
  /** An image's prepared bytes, which the draft keeps until it lands, as apps/web's. */
  dataUrl: Schema.NullOr(Schema.String),
  /** Whether storage refused those bytes, so a reload would lose the image. */
  notSaved: Schema.Boolean,
  /** Attachments added after it that landed first: it lands ahead of them, in added order. */
  later: Schema.optional(Schema.Array(Schema.String)),
});
export type PendingAttachment = typeof PendingAttachment.Type;

/**
 * apps/web's question attachment draft: a file given to one of a question's answers, kept apart
 * from the thread's draft and sent with the answer.
 */
export const QuestionAttachment = Schema.Struct({
  id: Schema.String,
  requestId: RuntimeRequestId,
  questionId: Schema.String,
  file: Schema.instanceOf(File),
  type: Schema.Literals(["image", "file"]),
  status: Schema.Literals(["uploading", "failed", "ready"]),
  error: Schema.NullOr(Schema.String),
  uploaded: Schema.NullOr(UploadedAttachment),
  previewUrl: Schema.NullOr(Schema.String),
  /** An uploaded image's content key, which tells a copy of an image the draft holds. */
  dedupKey: Schema.optional(Schema.String),
  /** An uploaded image's bytes as a data URL, kept as the draft keeps its own images'. */
  dataUrl: Schema.optional(Schema.String),
  /** The saved marker of a file whose upload never finished, to attach again (apps/web's). */
  reattach: Schema.optional(StoredDraftFile),
});
export type QuestionAttachment = typeof QuestionAttachment.Type;

/**
 * apps/web's question attachment preparation slot: a pasted image or file still downloading for
 * an answer. An option that sets the answer aside, or the question going, ends it (`live: false`),
 * so the bytes land in no answer.
 */
export const QuestionImport = Schema.Struct({
  contextId: Schema.String,
  requestId: RuntimeRequestId,
  questionId: Schema.String,
  live: Schema.Boolean,
});
export type QuestionImport = typeof QuestionImport.Type;

/**
 * Typed text an option set aside, by the question it was typed for, in the order set aside, with
 * the files given to that answer, which went to the thread's draft with it.
 */
export const SetAsideAnswer = Schema.Struct({
  requestId: RuntimeRequestId,
  questionId: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(QuestionAttachment),
});
export type SetAsideAnswer = typeof SetAsideAnswer.Type;

/**
 * Where saved keys' references go: `at` in `prompt`, while the draft still reads `prompt`; else
 * at its end.
 */
/** A question's answer that started a side chat with `/side`, cleared once the chat starts. */
export const SideChatAnswer = Schema.Struct({
  requestId: RuntimeRequestId,
  questionId: Schema.String,
  text: Schema.String,
});

export const KeysInsertAt = Schema.Struct({ prompt: Schema.String, at: Schema.Number });
export type KeysInsertAt = typeof KeysInsertAt.Type;

/** Where and with what input a click was made, as client-runtime's ComposerPress, less its time. */
export const ComposerPress = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  source: Schema.String,
});

export const ComposerModel = Schema.Struct({
  draft: Schema.String,
  cursor: Schema.NullOr(Schema.Number),
  /** The selection the editor last reported, which a path inserted from the caret replaces. */
  selection: Schema.optional(Schema.Struct({ start: Schema.Number, end: Schema.Number })),
  /** The editor last reported the whole draft selected, as Select All does. */
  promptSelectsAll: Schema.optional(Schema.Boolean),
  /** Edits typed since the draft was last saved; each one restarts the autosave's wait. */
  unsavedEdits: Schema.Number,
  /** Storage refused the last save; a hidden page saves again, as apps/web keeps the write pending. */
  saveRefused: Schema.optional(Schema.Boolean),
  /** The number of the last prompt editor report the composer took, applied or refused. */
  promptEditSeq: Schema.Number,
  attachments: Schema.Array(UploadedAttachment),
  previews: Schema.Record(Schema.String, Schema.String),
  /** Draft voice notes whose URL could not be minted, which read Unavailable. */
  unavailablePreviews: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The prepared image behind a draft attachment's thumbnail, by id, as an object URL the
   * lightbox opens, as apps/web's tiles. This session only: a reload opens the thumbnail.
   */
  fullImages: Schema.Record(Schema.String, Schema.String),
  /** apps/web's persisted image bytes: an uploaded image's prepared file, by attachment id. */
  imageBytes: Schema.Record(Schema.String, Schema.String),
  /**
   * apps/web's previous upload: what a staged file or attachment uploaded again for another machine
   * replaced, by its id, so moving the draft back takes that upload up again.
   */
  parkedUploads: Schema.Record(Schema.String, UploadedAttachment),
  uploading: Schema.Number,
  pending: Schema.Array(PendingAttachment),
  /** Files a reloaded draft names but no longer has, as apps/web's needs-reattach markers. */
  reattach: Schema.Array(StoredDraftFile),
  /** Attachments that are an annotation's screenshot, by id: no tile and no reference. */
  screenshots: Schema.Record(Schema.String, Schema.String),
  /** Byte keys of the draft's images and files, by attachment id, so a repeat is dropped. */
  imageKeys: Schema.Record(Schema.String, Schema.String),
  uploadError: Schema.NullOr(Schema.String),
  /** A send key waiting for the editor to answer with the text it shows (`seq` matches). */
  pendingSend: Schema.NullOr(
    Schema.Struct({
      seq: Schema.Number,
      alternate: Schema.Boolean,
      variant: Schema.optional(Schema.Literals(["background", "newThread", "next"])),
    }),
  ),
  /** The last answered send's `seq`, so the next request is always new to the editor. */
  lastSendSeq: Schema.Number,
  /**
   * Desktop captures flying into the attachment row: each tile is the flight's destination, and
   * shows the capture once it arrives, until its upload settles.
   */
  snapShotLandings: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      previewUrl: Schema.NullOr(Schema.String),
      source: Schema.optional(SnapShotSource),
      /** Staged tiles still uploading when it was captured, which keep their place ahead of it. */
      earlier: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  /** Desktop captures' window details, by attachment id, which their tiles show. */
  /** The staged file whose preview dialog is open: an attachment id or a pending id. */
  previewing: Schema.NullOr(Schema.String),
  /** A folder picked on this computer can be mentioned, so Attach offers Files / Folder. */
  folderPickable: Schema.Boolean,
  dismissedTrigger: Schema.NullOr(Schema.String),
  /** A trigger the caret moved into, which stays closed until the next edit. */
  caretClosedTrigger: Schema.NullOr(Schema.String),
  /** apps/web's remembered trigger: an `@` search typed on past a space, which the text can't show. */
  continuedTrigger: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["path", "pull-request", "slash-command", "skill"]),
      query: Schema.String,
      searchQuery: Schema.optionalKey(Schema.String),
      rangeStart: Schema.Number,
      rangeEnd: Schema.Number,
    }),
  ),
  menuIndex: Schema.Number,
  /** The pointer moved the highlight, so the menu leaves a partly hidden row where it is. */
  menuHovered: Schema.Boolean,
  fileQuery: Schema.NullOr(Schema.String),
  fileResults: Schema.Array(ProjectFileEntry),
  threadQuery: Schema.NullOr(Schema.String),
  threadResults: Schema.Array(ThreadSearchResult),
  projectResults: Schema.Array(ProjectMention),
  threadMentions: Schema.Array(ThreadMention),
  /** Preview annotations and terminal excerpts the draft cites, sent as context records. */
  annotations: Schema.Array(CitedContextRecord),
  /**
   * Review comments whose references left the text, kept so an undo or a failed send that brings
   * a reference back brings its comment back too, as apps/web's retained comments.
   */
  retainedReviewComments: Schema.Array(ReviewCommentContext),
  /** Files whose chip text left the draft, kept so the chip coming back brings the file back. */
  retainedFiles: Schema.Array(UploadedAttachment),
  /** A preview annotation asked to send once its files finish uploading. */
  sendAfterUpload: Schema.Boolean,
  /** apps/web's pendingDraftWork: a previewed file is on its way into this draft. */
  previewFilesPending: Schema.Boolean,
  /**
   * A `:skill` pick reading its skill file, which holds the send. The text it was picked in, and
   * the question whose answer that was, so the instructions land only where nothing has moved.
   */
  skillTextRead: Schema.NullOr(
    Schema.Struct({
      text: Schema.String,
      rangeStart: Schema.Number,
      rangeEnd: Schema.Number,
      question: Schema.NullOr(Schema.String),
    }),
  ),
  /** The rest of apps/web's getShortcutContext, as the chat's thread view and panels publish it. */
  threadShortcuts: Schema.Record(Schema.String, Schema.Boolean),
  /** A restored stash took the Enter still held down; its repeats must not reach the prompt. */
  holdingRestoreKey: Schema.Boolean,
  /** Focus is in the composer; on a phone, a composer without it rests as one row. */
  composerFocused: Schema.Boolean,
  /** Focus is in the prompt itself, where a question's option keys take Option (Alt). */
  promptFocused: Schema.Boolean,
  /** apps/web's isMobileViewport: the window is narrower than the `sm` breakpoint. */
  mobileViewport: Schema.Boolean,
  /** apps/web's useHasSoftwareKeyboard: a touch-first browser, never the desktop app. */
  softwareKeyboard: Schema.Boolean,
  /** The primary pointer is coarse, as `(pointer: coarse)` reports. */
  coarsePointer: Schema.Boolean,
  /**
   * apps/web's citation comment editor: the quote at `start` in the draft, the comment being
   * written, and the spaces a fresh Cite added, which Cancel takes out with the quote.
   */
  citationComment: Schema.NullOr(
    Schema.Struct({
      start: Schema.Number,
      draft: Schema.String,
      removeOnCancel: Schema.NullOr(
        Schema.Struct({ before: Schema.Boolean, after: Schema.Boolean }),
      ),
      /** Opened by a fresh Cite, so it shows under the quoted text while that is on screen. */
      atSource: Schema.Boolean,
      /** Escape or Cancel on a changed comment asks "Discard your comment?" first. */
      confirmingDiscard: Schema.Boolean,
    }),
  ),
  /** The quote whose chip the prompt editor has marked for the comment editor to anchor to. */
  citationAnchor: Schema.NullOr(Schema.Number),
  /** apps/web's stash highlight; null is the first entry. */
  stashHighlight: Schema.NullOr(Schema.String),
  /** apps/web's ContextChipPopover: the prompt chip whose details show, over its element. */
  contextDetails: Schema.NullOr(
    Schema.Struct({ contextId: Schema.String, anchorId: Schema.String }),
  ),
  /**
   * apps/web's PullRequestChip card: the prompt chip whose card shows, and whether the pointer is
   * on the chip or the card.
   */
  pullRequestCard: Schema.NullOr(
    Schema.Struct({
      contextId: Schema.String,
      anchorId: Schema.String,
      overChip: Schema.Boolean,
      overCard: Schema.Boolean,
    }),
  ),
  /** apps/web's code block language picker: the block's button, its language, and the search. */
  codeLanguagePicker: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ anchorId: Schema.String, language: Schema.String, query: Schema.String }),
    ),
  ),
  /** The last language picked for a code block, which the prompt editor applies once per `seq`. */
  codeLanguageChange: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ seq: Schema.Number, anchorId: Schema.String, language: Schema.String }),
    ),
  ),
  /** apps/web's ThreadContextChip card: the prompt's thread chip whose card shows. */
  threadCard: Schema.optional(
    Schema.NullOr(Schema.Struct({ contextId: Schema.String, anchorId: Schema.String })),
  ),
  panel: ComposerPanel,
  modelQuery: Schema.String,
  /** The model picker's tab: "favorites" or a provider instance. */
  pickerProvider: Schema.NullOr(PickerTab),
  modelIndex: Schema.Number,
  pickerPermissionsOpen: Schema.Boolean,
  /** A mouse press opened the model picker; its release on the trigger leaves it open. */
  modelOpenedOnPress: Schema.optional(Schema.Boolean),
  /** Providers whose older models the picker shows. */
  expandedLegacy: Schema.Array(ProviderInstanceId),
  /** Sub-provider sections whose models the picker shows. */
  expandedSubProviders: Schema.Array(Schema.String),
  defaultRuntimeMode: RuntimeModeValue,
  optionsByModel: Schema.Record(Schema.String, Schema.Array(ModelOptionSelection)),
  /** apps/web's stickyOptionsByModelByProvider, by `modelKey`: each model's last picked traits. */
  stickyOptions: Schema.Record(Schema.String, Schema.Array(ModelOptionSelection)),
  runtimeModeOverride: Schema.NullOr(RuntimeModeValue),
  freshSession: Schema.Boolean,
  keepFullHistory: Schema.Boolean,
  suggestion: Schema.NullOr(Schema.String),
  voice: VoiceState,
  /** No voice destination is chosen yet: the prompt's mic opens Settings, text fields hide theirs. */
  voiceNoDestination: Schema.Boolean,
  /**
   * apps/web's disconnectedLabel: the chosen environment's name while it is out of reach. The mic
   * stays, and a press says so instead of recording.
   */
  voiceDisconnected: Schema.NullOr(Schema.String),
  /** Set while `voice` is "failed". */
  voiceError: Schema.NullOr(VoiceError),
  /** Where the transcript goes: the prompt, or the open citation comment. */
  voiceTarget: Schema.Literals(["prompt", "comment"]),
  /** The question whose answer the prompt's dictation fills, kept as the card moves on. */
  voiceQuestion: Schema.NullOr(
    Schema.Struct({ requestId: RuntimeRequestId, questionId: Schema.String }),
  ),
  /** Another draft's dictation holds the microphone, so this mic waits. */
  voiceBusyElsewhere: Schema.Boolean,
  /** The draft already held text when this dictation began, so its level must not cover it. */
  voiceDraftHadText: Schema.Boolean,
  /** The prompt and its selection when this dictation began, which the transcript replaces. */
  voiceCaptured: Schema.optional(
    Schema.Struct({ text: Schema.String, start: Schema.Number, end: Schema.Number }),
  ),
  /** The transcript waiting on cleanup, which Skip inserts as it is. */
  voiceTranscript: Schema.NullOr(Schema.String),
  /** Finish was asked for while the recording was still starting. */
  voiceStopQueued: Schema.Boolean,
  /**
   * apps/web's send held while dictation finishes: the first Send, Steer or Queue choice, which
   * goes out once the transcript lands. Further sends meanwhile are ignored.
   */
  voiceSend: Schema.NullOr(
    Schema.Struct({
      alternate: Schema.Boolean,
      variant: Schema.optional(Schema.Literals(["background", "newThread", "next"])),
    }),
  ),
  /** apps/web's raw audio choice on this device; null until the first-use hint has shown. */
  voiceRawChoice: Schema.NullOr(Schema.Boolean),
  /** This recording is attached as audio for the model rather than transcribed. */
  voiceRaw: Schema.Boolean,
  /** The dictation chord held down, for hold-to-talk; `at` is its key event's time stamp. */
  voicePress: Schema.NullOr(
    Schema.Struct({
      code: Schema.String,
      modifiers: Schema.Array(Schema.String),
      at: Schema.Number,
    }),
  ),
  voiceSetup: Schema.NullOr(VoiceSetup),
  stash: Schema.Array(StashEntry),
  /** Bumped per stash; the stash badge replays its pulse for each new value. 0: never pulsed. */
  stashPulse: Schema.Number,
  /** Secure key / Secure all is storing the draft's pending keys. */
  securingKeys: Schema.Boolean,
  /** A key added while another save ran, saved right after it; `insertAt` as `StorePendingKeys`'. */
  secureQueued: Schema.NullOr(Schema.Struct({ insertAt: Schema.NullOr(KeysInsertAt) })),
  /**
   * apps/web's Add a secret dialog, open for the draft `owner`: the names its keys already use,
   * and where the key goes, the caret or where `/secret` was typed.
   */
  addingSecret: Schema.NullOr(
    Schema.Struct({
      owner: Schema.String,
      takenNames: Schema.Array(Schema.String),
      insertAt: KeysInsertAt,
    }),
  ),
  dragActive: Schema.Boolean,
  historyIndex: Schema.NullOr(Schema.Number),
  /** The older page recall asked for, and how many prompts it had already gone back past. */
  historyLoading: Schema.NullOr(Schema.Struct({ page: Schema.String, recalled: Schema.Number })),
  /** The environment whose reconnect outlasted apps/web's 2 s grace, so its banner shows. */
  reconnectGraceFor: Schema.NullOr(EnvironmentId),
  /** The failed server update the user dismissed, as `serverUpdateKey` names it. */
  dismissedServerUpdate: Schema.NullOr(Schema.String),
  /** The unreachable environment that has stayed so long enough to offer "Disconnect server". */
  disconnectOfferedFor: Schema.NullOr(EnvironmentId),
  limitRecovery: Schema.NullOr(LimitRecoveryNotice),
  /** Recovery deadlines (ISO) that have passed, so the banner reads "Reset" / "Resume now". */
  passedRecoveryDeadlines: Schema.Array(Schema.String),
  /** The recovery action awaiting the server, so only its button reads Saving. */
  recoveryPending: Schema.NullOr(Schema.Literals(["resume", "snooze"])),
  providerStatus: Schema.NullOr(ProviderStatusNotice),
  codexCliNotice: Schema.NullOr(CodexCliNoticeTarget),
  providerRefreshing: Schema.Boolean,
  projectClone: Schema.NullOr(ProjectCloneNotice),
  /**
   * A replacement being edited, with the draft it set aside. The stored draft keeps that draft
   * meanwhile, so a reload mid-edit loses nothing.
   */
  replacing: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      previousDraft: Schema.String,
      previousAttachments: Schema.Array(UploadedAttachment),
      previousPreviews: Schema.Record(Schema.String, Schema.String),
      /** The set-aside draft's chips' context, which comes back with it. */
      previousContext: Schema.optional(DraftContext),
      /** The replaced message's own attachments still kept; null when the edit is text only. */
      existing: Schema.NullOr(Schema.Array(UploadedAttachment)),
      existingPreviews: Schema.Record(Schema.String, Schema.String),
    }),
  ),
  /**
   * apps/web's Stop phases: asked and waiting, waited out (Stop works again), and landed, when the
   * action taking Stop's place ignores clicks for a moment so a repeat Stop click cannot send.
   */
  stopPhase: Schema.NullOr(Schema.Literals(["pending", "timedOut", "landed"])),
  /** A shortcut asked the stop: no pointer is over the action that takes Stop's place. */
  stopByShortcut: Schema.Boolean,
  /** The pointer press that last sent, while a press on the Stop taking its place could repeat it. */
  sendPress: Schema.NullOr(ComposerPress),
  /** Command (Ctrl elsewhere) is held, which flips the send button to the alternate action. */
  alternateHeld: Schema.Boolean,
  /** The answers being given to `pendingQuestion`, while the thread's own draft waits. */
  questionDraft: Schema.NullOr(QuestionDraft),
  /** Focus is on the open question's options, which keep it when the question moves on. */
  questionOptionsFocused: Schema.Boolean,
  /**
   * apps/web's composer typing guard: prompt edits typed since the last 1.5 s pause, a send or
   * leaving the prompt. A question that arrives meanwhile is held back, so keys meant for the
   * draft do not land in its answer.
   */
  typingEdits: Schema.Number,
  /**
   * apps/web's follow-up draft: the draft key whose text was there while a turn ran. Until it is
   * emptied, send-and-next's shared chord keeps it in the thread as the follow-up it was.
   */
  followUpDraftKey: Schema.optional(Schema.NullOr(Schema.String)),
  /** The question shown above the prompt; one that has not arrived yet waits a beat to be seen. */
  shownQuestion: Schema.NullOr(RuntimeRequestId),
  /** The question held back while typing, shown once typing pauses. */
  heldQuestion: Schema.NullOr(RuntimeRequestId),
  /** Typed answers an option set aside into the draft, which undo can take back out. */
  setAsideAnswers: Schema.Array(SetAsideAnswer),
  /** Files given to the open question's answers, by question. */
  questionAttachments: Schema.Array(QuestionAttachment),
  /** Pasted files still downloading for a question's answer. */
  questionImports: Schema.Array(QuestionImport),
  /**
   * Files, in the draft or a question's answer, whose upload stopped because the server's file
   * limit no longer takes them; each starts again once it fits.
   */
  limitHeld: Schema.Array(Schema.String),
  /** The model fallback windows dismissed in this composer (apps/web's dismissedFallbackWindow). */
  dismissedFallback: Schema.NullOr(Schema.String),
  /** apps/web's draft replyTo: the response the next message replies to. */
  replyTo: Schema.NullOr(ResponseContextRecord),
  /** apps/web's measured controls row: the permissions chip no longer fits beside the picker. */
  permissionsOverflow: Schema.Boolean,
  /** apps/web's icon-only block: the footer chip drops its label before it moves into "…". */
  permissionsCompact: Schema.Boolean,
  /** Workspaces (`provider\u0000cwd`) whose skill scan finished, found or not. */
  scannedWorkspaces: Schema.Array(Schema.String),
  /**
   * apps/web's usage limits panel: opened at `nowMs` for the thread, provider and question `key`
   * names, while a turn ran or not. A new turn or another key closes it.
   */
  usageLimits: Schema.NullOr(
    Schema.Struct({
      key: Schema.String,
      nowMs: Schema.Number,
      running: Schema.Boolean,
      /** Account labels the reader revealed. */
      revealed: Schema.Array(Schema.String),
      /** apps/web's canManageProviders: this session may spend a reset credit. */
      canRedeem: Schema.Boolean,
      /** The reset credit whose confirmation is open, by account id. */
      confirmingCredit: Schema.NullOr(
        Schema.Struct({ account: Schema.String, choice: ResetCreditChoiceView }),
      ),
      /** The last redemption's outcome, under the account it was for. */
      creditStatus: Schema.NullOr(Schema.Struct({ account: Schema.String, text: Schema.String })),
      /** The reset last confirmed, which alone reads "Using…" while it runs. */
      redeemingCredit: Schema.NullOr(Schema.Struct({ account: Schema.String, key: Schema.String })),
    }),
  ),
});
export type ComposerModel = typeof ComposerModel.Type;

/** What the composer reads from its queries. It is never kept in the Model. */
export interface ComposerData {
  readonly catalog: ComposerCatalog | null;
  /** The app's keymap, from the home machine's config; null while it loads. */
  readonly keybindings: ResolvedKeybindingsConfig | null;
  readonly settings: ComposerSettings;
  readonly favorites: ReadonlyArray<ModelFavorite>;
  readonly notices: ComposerEnvironmentNotices;
}

/** The Model with the query data, as the view and its helpers read them. */
export type ComposerView = ComposerModel & ComposerData;

export const ComposerMessage = UiSchema.TaggedEnum({
  UpdatedDraft: { value: Schema.String },
  ReceivedInsert: {
    seq: Schema.Number,
    text: Schema.String,
    thread: Schema.optional(ThreadMention),
    attachments: Schema.optional(Schema.Array(UploadedAttachment)),
    restore: Schema.optional(Schema.Array(RestoredFile)),
    context: Schema.optional(Schema.Array(CitedContextRecord)),
    replyTo: Schema.optional(ResponseContextRecord),
  },
  ReceivedRoomCheck: { seq: Schema.Number, count: Schema.Number },
  /** A drawing saved over the draft image `key` in the lightbox, as a new image file. */
  SavedImageDrawing: { key: Schema.String, file: Schema.instanceOf(File) },
  ReceivedFocusRequest: { seq: Schema.Number },
  ReceivedConsumeForkRequest: {
    seq: Schema.Number,
    expected: Schema.String,
    rangeStart: Schema.Number,
    rangeEnd: Schema.Number,
    sourceThreadId: ThreadId,
    runId: RunId,
  },
  ReceivedStopRequest: { seq: Schema.Number },
  ReceivedArtifactTemplateRequest: { seq: Schema.Number, template: ArtifactTemplate },
  ReceivedAttachRequest: { seq: Schema.Number, files: Schema.Array(Schema.instanceOf(File)) },
  ReceivedPasteRequest: { seq: Schema.Number, text: Schema.String, asText: Schema.Boolean },
  ReceivedSendQueuedRequest: { seq: Schema.Number, text: Schema.String },
  ReceivedSendCommandRequest: {
    seq: Schema.Number,
    text: Schema.String,
    failureMessage: Schema.String,
  },
  FailedSendCommand: { message: Schema.String },
  ReceivedCancelReplacementRequest: { seq: Schema.Number },
  ReceivedPlacePromptRequest: {
    seq: Schema.Number,
    text: Schema.String,
    hiddenCharacters: Schema.Number,
    replace: Schema.Boolean,
  },
  ReceivedLinkedPromptFailure: { seq: Schema.Number, message: Schema.String },
  FailedSendQueued: { message: Schema.String },
  ReceivedReplyRequest: { seq: Schema.Number, response: ResponseContextRecord },
  CancelledReply: {},
  PressedReplySource: {},
  /** The provider was asked for this workspace's skills, and answered or failed. */
  FinishedWorkspaceScan: { key: Schema.String },
  MovedCaret: { cursor: Schema.Number },
  /** The prompt editor's text and caret after an edit or a caret move. */
  EditedPrompt: {
    /** The report's number; the editor numbers its reports in order. */
    seq: Schema.Number,
    value: Schema.String,
    cursor: Schema.Number,
    textChanged: Schema.Boolean,
    /** Where the selection from `cursor` ends, when text is selected. */
    selectionEnd: Schema.optional(Schema.Number),
    /** The whole draft is selected, which the offsets can understate (a heading's `# `). */
    selectsAll: Schema.optional(Schema.Boolean),
  },
  /** No edit for the autosave's wait since the last one. */
  PausedTyping: {},
  /** The tab was hidden, which is the last moment a closing tab runs reliably. */
  HidPage: {},
  /** A printable key pressed with nothing editable focused, which goes into the prompt. */
  TypedAwayFromPrompt: { key: Schema.String },
  PressedEditKey: { text: Schema.String, cursor: Schema.Number },
  /** A file mention chip in the prompt, pressed to preview the file. */
  PressedMention: { path: Schema.String },
  /** A file link in the open question's text or an option's preview. */
  PressedQuestionFileLink: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    isDirectory: Schema.Boolean,
  },
  /** A question's link to a file outside the workspace, opened or revealed by the host. */
  PressedQuestionPath: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    reveal: Schema.Boolean,
  },
  /** The prompt editor marked the open quote's chip, or none, for its comment editor. */
  AnchoredCitation: { start: Schema.NullOr(Schema.Number) },
  ReceivedPromptToSend: { seq: Schema.Number, value: Schema.String, cursor: Schema.Number },
  PressedSendKey: {
    alternate: Schema.Boolean,
    /**
     * `composer.sendBackground` (draft), or `composer.sendAndNewThread` or
     * `composer.sendAndNextThread` (thread).
     */
    variant: Schema.optional(Schema.Literals(["background", "newThread", "next"])),
  },
  /** A document keybinding the composer handles, resolved against the user's keymap. */
  PressedShortcut: { command: Schema.String },
  /** `press` is null for the keyboard, which cannot repeat a click. */
  PressedSend: { alternate: Schema.Boolean, press: Schema.NullOr(ComposerPress) },
  PressedStop: { press: Schema.NullOr(ComposerPress) },
  /** A press on Stop no longer repeats the send before it. */
  ExpiredSendPress: {},
  /** The stop waited 10 s without the turn ending, so Stop works again. */
  ElapsedStopWait: {},
  /** The draft now holding text during a turn, or null once it is empty. */
  ChangedFollowUpDraft: { key: Schema.NullOr(Schema.String) },
  /** The turn ended after a stop. */
  StoppedRun: {},
  /** The click guard after a landed stop ran out, or a new turn started. */
  EndedStopGuard: {},
  /** Command (Ctrl elsewhere) went down or up while a turn runs. */
  ChangedAlternateModifier: { held: Schema.Boolean },
  PressedAttach: {},
  MovedMenuHighlight: { delta: Schema.Number },
  PickedMenuItem: { id: Schema.String },
  DismissedMenu: {},
  DismissedPanels: {},
  /** A composer menu closed; one closed by Escape or a pick hands focus back to the prompt. */
  ClosedComposerMenu: { refocus: Schema.Boolean },
  PressedModelSearchEscape: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  /** `selection` is the prompt text that pasting only files replaces with their chips. */
  DroppedFiles: {
    files: Schema.Array(Schema.instanceOf(File)),
    selection: Schema.optional(Schema.Struct({ start: Schema.Number, end: Schema.Number })),
  },
  /** A drop split into files to attach and the folders it mentions, as apps/web's composer. */
  ResolvedDrop: {
    files: Schema.Array(Schema.instanceOf(File)),
    selection: Schema.optional(Schema.Struct({ start: Schema.Number, end: Schema.Number })),
    mentions: Schema.Array(Schema.String),
    errors: Schema.Array(Schema.String),
  },
  /** apps/web's local path fallback: the paths of files the server could not take, to insert. */
  ResolvedLocalFilePaths: {
    paths: Schema.Array(Schema.String),
    errors: Schema.Array(Schema.String),
    /**
     * Files past the usual cap whose path could not be used; they upload instead, behind only the
     * `earlier` attachments that were ahead of them when they were picked.
     */
    uploads: Schema.Array(Schema.Struct({ file: Schema.instanceOf(File), earlier: Schema.Number })),
  },
  /** apps/web's preview hand-off: a capture's files, and an annotation to cite and maybe send. */
  ReceivedPreviewDelivery: {
    files: Schema.Array(Schema.instanceOf(File)),
    /** Each file's path on this computer, when it is a saved file there (a recording). */
    localPaths: Schema.optional(Schema.Array(Schema.NullOr(Schema.String))),
    annotation: Schema.NullOr(PreviewAnnotationContextRecord),
    send: Schema.Boolean,
  },
  /** apps/web's onAttachPreviewFile: a previewed file read for the draft, staged in place. */
  ReceivedPreviewFile: { file: Schema.instanceOf(File) },
  /** apps/web's onAttachPreviewFile failure; `error` null when nothing better is known. */
  FailedPreviewFile: { error: Schema.NullOr(MarkedText) },
  /** apps/web: the file was read, but the composer no longer belongs to the shown thread. */
  RefusedPreviewFile: {},
  ChangedPreviewFilesPending: { pending: Schema.Boolean },
  /** A `:skill` pick's instructions, null when the file was missing, partial or unreadable. */
  ReadSkillText: { instructions: Schema.NullOr(Schema.String) },
  ChangedThreadShortcuts: { values: Schema.Record(Schema.String, Schema.Boolean) },
  /** apps/web's addTerminalContext: a terminal selection to cite at the caret. */
  ReceivedTerminalContext: { record: TerminalContextRecord },
  /** apps/web's addReviewComment: a panel's comment on diff or file lines, cited at the end. */
  ReceivedReviewComment: { comment: ReviewCommentContext },
  /** apps/web's writeHandoffToComposer: a pull request panel's ask, added to the draft. */
  ReceivedHandoff: { handoff: PullRequestHandoff },
  /** apps/web's removeReviewComment: a panel deleted one of the draft's comments. */
  ReceivedReviewCommentRemoval: { id: Schema.String },
  /** A refreshed diff moved these of the draft's comments onto the lines they quote. */
  ReceivedReviewCommentMoves: { comments: Schema.Array(ReviewCommentContext) },
  /** apps/web's citeAssistantText: a response's quote at the caret, its comment editor open. */
  ReceivedCitation: { citation: AssistantCitation },
  PressedCitationSource: { path: Schema.String },
  PressedCitationComment: { start: Schema.Number },
  ChangedCitationComment: { draft: Schema.String },
  /** Enter saves the comment; Command/Ctrl+Enter saves it and sends. */
  SubmittedCitationComment: { send: Schema.Boolean },
  /** Escape or Cancel: closes an unchanged comment, and asks before discarding a changed one. */
  CancelledCitationComment: {},
  /** A held or modified Escape, or a held Enter, in the comment editor: claimed, and nothing more. */
  HeldCitationCommentKey: {},
  PressedDiscardCitationComment: {},
  PressedKeepEditingCitationComment: {},
  PressedCitationCommentField: {},
  FocusedCitationCommentField: {},
  /** The comment popover closed some other way, such as a press outside it. */
  DismissedCitationComment: {},
  /** The quoted response left the timeline (a virtualized row unloaded, or it changed). */
  LostCitationSource: {},
  /** Pasted text long enough to attach as a file, replacing the selection (markdown offsets). */
  PastedLongText: {
    text: Schema.String,
    selection: Schema.Struct({ start: Schema.Number, end: Schema.Number }),
  },
  /** Pasted text that would overflow the prompt and cannot be attached either. */
  PastedTooLarge: { reason: Schema.Literals(["message", "attachment"]) },
  /** A pasted image whose bytes have not arrived yet, as a Universal Clipboard photo. */
  PastedUnreadyImage: {},
  /** API keys a paste held, which wait as chips until secured, removed or pasted as is. */
  PastedSecrets: {
    keys: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        value: Schema.Redacted(Schema.String),
        text: Schema.Redacted(Schema.String),
      }),
    ),
  },
  PressedRemoveKey: { id: Schema.Number },
  PressedPasteKeyAsIs: { id: Schema.Number },
  RenamedKey: { id: Schema.Number, name: Schema.String },
  PressedReplaceKey: { id: Schema.Number },
  PressedSecureKeys: {},
  /** The keys the server kept, in order, up to the first it did not. */
  StoredKeys: {
    owner: Schema.String,
    saved: Schema.Array(Schema.Struct({ key: PendingKey, file: Schema.String })),
    failed: Schema.Boolean,
    /** Why a key read through a secret provider was not kept, which the user may fix. */
    detail: Schema.NullOr(Schema.String),
    insertAt: Schema.NullOr(KeysInsertAt),
  },
  /** The attach menu's Secret…: the dialog opens with the key going at the caret. */
  PressedAddSecret: {},
  AddedSecret: { name: Schema.String, secret: AddedSecret },
  ClosedAddSecret: {},
  /** Text a T3 copy made, with the records its chips name, pasted in place of `selection`. */
  PastedContext: {
    text: Schema.String,
    context: ComposerContextClipboardFragment,
    selection: Schema.Struct({ start: Schema.Number, end: Schema.Number }),
  },
  /**
   * That paste with fresh ids for the records it brings and the machines this one links to. `draft`
   * is the prompt it was pasted into; once the prompt has changed, it goes at the caret instead.
   */
  PreparedPastedContext: {
    text: Schema.String,
    context: ComposerContextClipboardFragment,
    selection: Schema.Struct({ start: Schema.Number, end: Schema.Number }),
    draft: Schema.String,
    ids: Schema.Array(Schema.String),
    linked: Schema.Array(EnvironmentId),
  },
  /** A pasted image or file, read from where it was copied, to attach under its chip. */
  ReceivedPastedAttachment: {
    contextId: Schema.String,
    annotation: Schema.NullOr(Schema.String),
    file: Schema.instanceOf(File),
  },
  /** A pasted image or file that could not be read from where it was copied. */
  FailedPastedAttachment: {
    contextId: Schema.String,
    name: Schema.String,
    reason: Schema.Literals(["disconnected", "unreachable", "unavailable", "download"]),
  },
  SucceededUploadFile: {
    attachment: UploadedAttachment,
    previewUrl: Schema.NullOr(Schema.String),
    /** An image's prepared file as an object URL, which the lightbox opens at full size. */
    fullUrl: Schema.optional(Schema.String),
    snapShotId: Schema.optional(Schema.String),
    pendingId: Schema.optional(Schema.String),
    dedupKey: Schema.optional(Schema.String),
    /** An image's uploaded bytes as a data URL, which the draft keeps to upload it again. */
    dataUrl: Schema.optional(Schema.String),
  },
  /** Files dropped on this thread's sidebar row arrived for the draft. */
  ReceivedPendingFileDrops: {},
  ReceivedReturnedQuestions: {},
  /** The draft moved to another machine while it held uploads on the one it left. */
  MovedUploadsMachine: { environmentId: EnvironmentId },
  /** Those uploads, with the files the page's queue still holds for them. */
  ReadMovedUploads: {
    environmentId: EnvironmentId,
    attachmentIds: Schema.Array(Schema.String),
    held: Schema.Array(
      Schema.Struct({ attachmentId: Schema.String, file: Schema.instanceOf(File) }),
    ),
  },
  FailedUploadFile: {
    message: Schema.String,
    snapShotId: Schema.optional(Schema.String),
    pendingId: Schema.optional(Schema.String),
    /** The file itself was refused, such as an image too large even compressed: no Retry. */
    refused: Schema.optional(Schema.Boolean),
  },
  PressedRetryAttachment: { id: Schema.String },
  ReadDraftImage: { id: Schema.String, dataUrl: Schema.String },
  SavedDraft: { unsaved: Schema.Array(Schema.String), saved: Schema.Boolean, warn: Schema.Boolean },
  RemovedPendingAttachment: { id: Schema.String },
  RemovedQuestionAttachment: { id: Schema.String },
  /** Question files saved unfinished, asked back by id: those the page's queue still holds. */
  TookBackQuestionUploads: {
    ids: Schema.Array(Schema.String),
    files: Schema.Array(Schema.Struct({ id: Schema.String, file: Schema.instanceOf(File) })),
  },
  /** The files not uploaded yet that the server's known file limit doesn't take. */
  ChangedUploadLimit: { oversized: Schema.Array(Schema.String) },
  PressedRetryQuestionAttachment: { id: Schema.String },
  /** An image tile pressed: the lightbox opens on it, with the draft's other images. */
  PressedAttachmentImage: { id: Schema.String },
  /** A file tile or chip pressed: its preview opens, or a video plays in the lightbox. */
  PressedAttachmentFile: { id: Schema.String },
  /** An attachment's chip in the prompt pressed, by its context id. */
  PressedAttachmentChip: { contextId: Schema.String },
  /** A voice note chip came into view with no URL to play: its upload's is minted. */
  RequestedVoiceChipSource: { contextId: Schema.String },
  /** A staged file's object URL, made to preview or play it. */
  ReceivedLocalPreview: { id: Schema.String, url: Schema.String, open: Schema.Boolean },
  /** A draft voice note's URL could not be minted. */
  FailedVoicePreview: { id: Schema.String },
  ClosedAttachmentPreview: {},
  PressedContextDetails: { contextId: Schema.String, anchorId: Schema.String },
  PressedCodeLanguage: { anchorId: Schema.String, language: Schema.String },
  UpdatedCodeLanguageQuery: { query: Schema.String },
  PickedCodeLanguage: { language: Schema.String },
  ClosedCodeLanguagePicker: {},
  PressedPullRequestChip: { url: Schema.String },
  HoveredPullRequestChip: { contextId: Schema.String, anchorId: Schema.String },
  LeftPullRequestChip: {},
  EnteredPullRequestCard: {},
  LeftPullRequestCard: {},
  ElapsedPullRequestCardClose: {},
  ClosedPullRequestCard: {},
  HoveredThreadChip: { contextId: Schema.String, anchorId: Schema.String },
  LeftThreadChip: {},
  HighlightedStash: { id: Schema.String },
  MovedStashHighlight: { delta: Schema.Number },
  /** A stash key held down: its repeats do nothing, as apps/web's suppressHeldKey. */
  RepeatedStashKey: {},
  ClosedContextDetails: {},
  /** The replaced message's own attachment removed from the edit. */
  RemovedReplacedAttachment: { id: ChatAttachmentId },
  /** Closing by Escape or a pick hands focus back to the prompt. */
  ToggledAttachMenu: { open: Schema.Boolean, refocus: Schema.Boolean },
  PressedPickFolder: {},
  ReceivedFolderPickable: { pickable: Schema.Boolean },
  FailedFolderPicker: {},
  /** Threads dragged in from the sidebar. */
  DroppedThreads: { threads: Schema.Array(ScopedThreadRef) },
  /** Dropped threads resolved: this and linked machines' as mentions, others' still to import. */
  ResolvedDroppedThreads: {
    mentions: Schema.Array(ThreadMention),
    imports: Schema.Array(ScopedThreadRef),
  },
  /** A dropped thread from another machine, read as its transcript file, or why it wasn't. */
  ImportedDroppedThread: {
    toastId: Schema.String,
    file: Schema.NullOr(Schema.instanceOf(File)),
    failure: Schema.NullOr(Schema.Literals(["unreadable", "too-large"])),
  },
  /** The desktop app began a window capture, which can fly into the attachment row. */
  StartedSnapShot: { id: Schema.String },
  ReceivedSnapShot: {
    id: Schema.String,
    file: Schema.instanceOf(File),
    previewUrl: Schema.NullOr(Schema.String),
    source: Schema.optional(SnapShotSource),
  },
  /** A capture's tile waited out the desktop's flight without the capture arriving. */
  ExpiredSnapShotLanding: { id: Schema.String },
  /** The desktop app lost a window capture; empty when it gave no reason. */
  FailedSnapShot: { message: Schema.String, id: Schema.NullOr(Schema.String) },
  RemovedAttachment: { id: ChatAttachmentId },
  EnteredDropZone: {},
  LeftDropZone: {},
  RequestedOpenPanel: { panel: ComposerPanel },
  /** apps/web: a mouse press on the closed model picker's trigger opens it before release. */
  PressedModelTrigger: {},
  /** The model picker's trigger was clicked while it was open. */
  ClickedOpenModelTrigger: {},
  HoveredMenuItem: { index: Schema.Number },
  SucceededSearchFiles: { query: Schema.String, entries: Schema.Array(ProjectFileEntry) },
  SucceededSearchThreads: {
    query: Schema.String,
    threads: Schema.Array(ThreadSearchResult),
    projects: Schema.Array(ProjectMention),
  },
  ToggledModelPicker: {},
  UpdatedModelQuery: { query: Schema.String },
  /** Left in an empty model search, or Shift+Tab, as apps/web moves focus to the provider rail. */
  PressedModelSearchRailKey: {},
  /** Right arrow at the search's end; the highlighted model, when another, is picked first. */
  PressedModelSearchEffortKey: {
    provider: Schema.optional(ProviderInstanceId),
    model: Schema.optional(Schema.String),
  },
  SelectedPickerProvider: { provider: PickerTab },
  MovedModelHighlight: { delta: Schema.Number },
  HoveredModelRow: { index: Schema.Number },
  ToggledFavorite: { provider: ProviderInstanceId, model: Schema.String },
  ToggledPickerPermissions: { open: Schema.Boolean },
  ReceivedDefaultRuntimeMode: { runtimeMode: RuntimeModeValue },
  PickedModel: { provider: ProviderInstanceId, model: Schema.String },
  ToggledModelSelection: { provider: ProviderInstanceId, model: Schema.String },
  ToggledLegacyModels: { provider: ProviderInstanceId },
  ToggledSubProviderSection: { key: Schema.String },
  SelectedModelOption: { id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) },
  PressedHistoryKey: { direction: Schema.Literals(["back", "forward"]) },
  ReceivedEarlierPrompts: {},
  LeftPrompt: {},
  FocusedPrompt: {},
  /** Focus came into the composer from outside it. */
  FocusedComposer: {},
  /** Focus went from the composer to somewhere outside it. */
  BlurredComposer: {},
  ChangedMobileViewport: { mobile: Schema.Boolean },
  ChangedPrimaryPointer: { coarse: Schema.Boolean },
  /** apps/web's expandMobileComposer: the resting row was pressed. */
  PressedRestingPrompt: {},
  ToggledRuntimeMenu: {},
  /** The controls row measured whether the permissions chip still fits. */
  ChangedPermissionsFit: { overflow: Schema.Boolean, compact: Schema.Boolean },
  PickedRuntimeMode: { runtimeMode: RuntimeModeValue },
  FailedSend: {
    message: Schema.String,
    text: Schema.String,
    attachments: Schema.Array(UploadedAttachment),
    previews: Schema.Record(Schema.String, Schema.String),
    /** A side chat started from a question's answer, which stays where it is. */
    answer: Schema.optional(SideChatAnswer),
  },
  SucceededStartSideChat: { threadId: ThreadId, answer: Schema.optional(SideChatAnswer) },
  /**
   * apps/web's useSideChat: a side chat message sent before may have landed, so it was not sent
   * again. The draft comes back, and `warning` asks whether to forget that attempt.
   */
  UnconfirmedSideChat: {
    attempt: SideChatAttempt,
    warning: Schema.String,
    text: Schema.String,
    attachments: Schema.Array(UploadedAttachment),
    previews: Schema.Record(Schema.String, Schema.String),
    answer: Schema.optional(SideChatAnswer),
  },
  /** A send that waited on uploads failed; its draft takes it back from `HeldSendFailures`. */
  ReceivedHeldSendFailures: {},
  /** The files a failed held send waited for, back from the page's queue as tiles. */
  RestoredHeldUploads: {
    files: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        file: Schema.instanceOf(File),
        replaces: Schema.Array(Schema.String),
      }),
    ),
  },
  CancelledFreshSession: {},
  ToggledKeepFullHistory: {},
  ReceivedPromptSuggestion: { text: Schema.NullOr(Schema.String) },
  AcceptedPromptSuggestion: {},
  /** Escape in an empty prompt set the offered suggestion aside. */
  DismissedPromptSuggestion: {},
  ToggledStash: {},
  PressedStashShortcut: {},
  PressedStashShortcutBehindModal: {},
  /** `mentionsReadable`: whether this machine reads the other machines' threads it mentions. */
  RestoredStash: { id: Schema.String, mentionsReadable: Schema.optional(Schema.Boolean) },
  RepeatedRestoreKey: {},
  /** A held send-queued key's repeat, which neither sends again nor types a line break. */
  RepeatedQueueKey: {},
  ReleasedRestoreKey: {},
  DeletedStash: { id: Schema.String },
  StoredStash: { entries: Schema.Array(StashEntry) },
  CompletedLoadComposerState: {
    draft: Schema.NullOr(StoredDraft),
    stash: Schema.Array(StashEntry),
    /** Sends that waited on uploads and failed while the draft was away. */
    heldFailures: Schema.optional(Schema.Array(HeldSendFailure)),
    /** Files dropped on the thread's sidebar row while its composer was away. */
    drops: Schema.optional(Schema.Array(Schema.instanceOf(File))),
    /** Questions that closed unsent while the composer was away. */
    returned: Schema.optional(Schema.Array(ReturnedQuestion)),
    /** The draft was begun while its thread's turn ran (apps/web's follow-up draft). */
    followUp: Schema.optional(Schema.Boolean),
    /** The draft's files the page's queue still holds, which come back as live tiles. */
    held: Schema.optional(
      Schema.Array(Schema.Struct({ id: Schema.String, file: Schema.instanceOf(File) })),
    ),
  },
  PressedVoice: {},
  /** The pointer or focus reached an idle mic, so the environment's model can load ahead. */
  ReachedVoiceMic: {},
  /** The citation comment editor's own dictation (apps/web's TextFieldSpeechControls). */
  PressedCommentVoice: {},
  PressedFinishVoice: {},
  CancelledVoice: {},
  StartedVoice: {},
  ChangedVoiceRawChoice: { choice: Schema.NullOr(Schema.Boolean) },
  /** A raw recording, as the WAV file it attaches to the draft. */
  SucceededRawVoice: { file: Schema.instanceOf(File) },
  NeededVoiceModel: {
    modelId: Schema.String,
    benchmarkTier: SpeechBenchmarkTier,
    clientHost: Schema.Boolean,
  },
  UnavailableVoice: { reason: Schema.String },
  /** No destination is chosen yet, so the mic opened Voice settings instead of recording. */
  NeededVoiceDestination: {},
  /** This device's voice choice changed (in Settings, or another tab): what the mic offers now. */
  ChangedVoiceDestination: {
    available: Schema.Boolean,
    noDestination: Schema.Boolean,
    disconnected: Schema.NullOr(Schema.String),
  },
  ChangedVoiceBusyElsewhere: { busy: Schema.Boolean },
  /** Whether the draft holds attachments, uploaded or on their way, as its host is told. */
  ReportedAttachments: { present: Schema.Boolean },
  /** Whether the draft names saved API keys, as its host is told. */
  ReportedSavedKeys: { present: Schema.Boolean },
  /** This draft's composer came back while its detached recording still runs, and takes it. */
  /** `raw`: the recording attaches to the draft, as apps/web's attachRecording. */
  AdoptedVoice: { draftHadText: Schema.Boolean, raw: Schema.Boolean },
  /** A raw recording the indicator stopped while this composer was away, to attach. */
  ReceivedVoiceRecording: { file: Schema.instanceOf(File) },
  /** The transcript of this draft's detached dictation, finished while its composer is here. */
  ReceivedVoiceTranscript: { text: Schema.String, target: VoiceTarget },
  ElapsedQuietNoSpeech: {},
  /** Voice input is off on this device, so nothing recorded. */
  FoundVoiceOff: {},
  SucceededStopVoice: { text: Schema.String, cleanUp: Schema.Boolean },
  SucceededCleanUpVoice: { text: Schema.String },
  FailedCleanUpVoice: {},
  PressedSkipCleanup: {},
  FailedVoice: { error: VoiceError },
  /** The recording failed on its own: its mic disconnected or muted, or its audio stopped. */
  InterruptedVoice: { code: Schema.Literals(["microphone-disconnected", "microphone-failed"]) },
  /** The error pill's Retry or Record again, or the dictation shortcut while it shows. */
  PressedRetryVoice: {},
  /** The dictation chord went down; `at` is the event's time stamp. */
  PressedDictationKey: {
    code: Schema.String,
    modifiers: Schema.Array(Schema.String),
    at: Schema.Number,
  },
  /** The window lost focus while a key was held: a restored stash's Enter, dictation, or Command. */
  BlurredWindow: { at: Schema.Number },
  /** A key went up while the dictation chord was held. */
  ReleasedDictationKey: {
    code: Schema.NullOr(Schema.String),
    key: Schema.NullOr(Schema.String),
    at: Schema.Number,
  },
  LoadedVoiceSetup: {
    model: Schema.NullOr(VoiceSetupModel),
    language: Schema.NullOr(Schema.String),
    catalogFailed: Schema.Boolean,
  },
  PressedRetryVoiceModels: {},
  PressedDownloadVoiceModel: {},
  ReceivedVoiceModelProgress: {
    downloaded: Schema.NullOr(Schema.Number),
    verifying: Schema.Boolean,
  },
  CompletedVoiceModelDownload: { ready: Schema.Boolean, error: Schema.NullOr(Schema.String) },
  PressedCancelVoiceModelDownload: {},
  DismissedVoiceSetup: {},
  PressedOpenVoiceSettings: { section: Schema.Literals(["models", "voice"]) },
  ReceivedVoiceMicrophones: {
    microphones: Schema.Array(Schema.Struct({ deviceId: Schema.String, label: Schema.String })),
  },
  PressedRefreshVoiceMicrophones: {},
  PickedVoiceMicrophone: { entry: VoiceMicrophoneEntry },
  PressedStartDictating: {},
  /** The environment's connection or server update notice changed. */
  ChangedNotices: {},
  ElapsedReconnectGrace: { environmentId: EnvironmentId },
  PressedRetryConnection: { environmentId: EnvironmentId },
  PressedReloadPage: {},
  DismissedServerUpdate: { key: Schema.String },
  ElapsedDisconnectDelay: { environmentId: EnvironmentId },
  PressedDisconnectServer: { environmentId: EnvironmentId },
  ReceivedReplaceRequest: {
    seq: Schema.Number,
    id: Schema.String,
    text: Schema.String,
    attachments: Schema.NullOr(Schema.Array(UploadedAttachment)),
    previews: Schema.Record(Schema.String, Schema.String),
    /** The message's excerpts, comments, page notes and thread mentions, as editable chips. */
    annotations: Schema.optional(Schema.Array(CitedContextRecord)),
    threadMentions: Schema.optional(Schema.Array(ThreadMention)),
    /** The response the message replies to, above the composer while it is edited. */
    replyTo: Schema.optional(ResponseContextRecord),
  },
  CancelledReplacement: {},
  ReceivedLimitRecovery: { notice: Schema.NullOr(LimitRecoveryNotice) },
  PassedRecoveryDeadline: { at: Schema.String },
  PressedRecoveryAction: { action: Schema.Literals(["resume", "snooze"]) },
  CompletedRecoveryAction: {},
  FailedRecoveryAction: { action: Schema.Literals(["resume", "snooze"]), message: Schema.String },
  ReceivedProviderStatus: { notice: Schema.NullOr(ProviderStatusNotice) },
  PressedRefreshProviderStatus: {},
  CompletedRefreshProviderStatus: {},
  DismissedProviderStatus: { key: Schema.String },
  ReceivedCodexCliNotice: { notice: Schema.NullOr(CodexCliNoticeTarget) },
  DismissedCodexCliNotice: {},
  /** Opens Providers settings, at `instanceId` when the control names one, as apps/web. */
  PressedOpenProviderSetup: { instanceId: Schema.optional(ProviderInstanceId) },
  PressedSetUpProvider: {},
  ReceivedProjectClone: { clone: Schema.NullOr(ProjectCloneNotice) },
  PressedProjectCloneAction: { action: Schema.Literals(["cancel", "retry", "remove"]) },
  FailedProjectCloneAction: {
    action: Schema.Literals(["cancel", "retry", "remove"]),
    message: Schema.String,
  },
  /** The failed clone's project is gone, and with it these drafts that held nothing. */
  RemovedClonedProject: { draftIds: Schema.Array(DraftId) },
  /** `stayed`: the page is still the one the disconnect started from. */
  SucceededDisconnectServer: { stayed: Schema.Boolean },
  FailedDisconnectServer: { message: Schema.String },
  PressedUseDefaultModel: {},
  DismissedModelFallback: { key: Schema.String },
  /** `/usage-limits` found a report; the panel opens as of the clock read then. */
  OpenedUsageLimits: { nowMs: Schema.Number },
  /** Whether this session may spend a reset credit, once its grants are known. */
  ResolvedUsageLimitsGrant: { key: Schema.String, canRedeem: Schema.Boolean },
  /** A reset credit's "Use" in the usage limits panel, which asks first. */
  PressedUseCredit: { account: Schema.String, choice: ResetCreditChoiceView },
  ClosedCreditDialog: {},
  PressedConfirmCredit: {},
  CompletedRedeemCredit: { account: Schema.String, status: Schema.String },
  DismissedUsageLimits: {},
  /** The panel's key or the running turn changed while it was open. */
  ChangedUsageLimitsScope: { key: Schema.String, running: Schema.Boolean },
  ToggledUsageLimitsAccount: { account: Schema.String },
  /**
   * Codex `/feedback` found whether the thread has a provider session to report on; with one,
   * the upload starts and the draft clears.
   */
  CheckedCodexFeedback: {
    started: Schema.Boolean,
    command: Schema.String,
    reason: Schema.optional(Schema.String),
  },
  PressedCopyFeedbackId: { feedbackId: Schema.String },
  FailedCopyFeedbackId: { message: Schema.String },
  DismissedFeedback: { id: Schema.String },
  PressedRestoreBranch: {},
  DismissedBranchMismatch: { key: Schema.String },
  PressedHandoffAction: { action: Schema.Literals(["cancel", "adopt", "open", "retry"]) },
  DismissedHandoff: { handoffId: Schema.String },
  /** The held send's Cancel, Escape in the prompt, or an edit: the message is not sent. */
  CancelledHeldSend: {},
  /** A pending question reached the composer, which shows it unless typing holds it back. */
  ArrivedQuestion: {
    requestId: RuntimeRequestId,
    /** Its answers given before this composer was here (apps/web's pending user-input drafts). */
    stored: Schema.optionalKey(QuestionDraft),
    /** Files given to its answers before this composer was here (apps/web's question drafts). */
    files: Schema.optionalKey(Schema.Array(SavedQuestionFile)),
  },
  /** Prompt typing paused for apps/web's COMPOSER_TYPING_IDLE_MS. */
  ElapsedTypingIdle: {},
  /** An option of the open question, pressed or picked by its number key. */
  PickedQuestionOption: { value: Schema.String },
  /** A single choice was shown picked for a moment, so the question moves on. */
  ElapsedOptionPause: { requestId: RuntimeRequestId, questionId: Schema.String },
  FocusedQuestionOptions: {},
  LeftQuestionOptions: {},
  ToggledQuestionOptions: {},
  PressedPreviousQuestion: {},
  PressedDismissQuestion: {},
});
export type ComposerMessage = typeof ComposerMessage.Type;

export const ComposerEvents = UiSchema.TaggedEnum({
  /** The composer sent a prompt into its thread itself, as `SubmittedPrompt` leaves to its owner. */
  SentPrompt: {},
  /** apps/web's send-and-next: after the send, open the next thread in the sidebar. */
  RequestedNextThread: {},
  /** A command sent for its thread (`SendCommand`) failed; the thread shows why. */
  FailedSendCommand: { message: Schema.String },
  /** `/side` started this side chat; its thread opens it in the right panel, as apps/web. */
  StartedSideChat: { threadId: ThreadId },
  /**
   * `/fork` was chosen or sent; the thread finds its reply, then asks `ConsumeFork`. The draft
   * keeps the command until then.
   */
  RequestedFork: { expected: Schema.String, rangeStart: Schema.Number, rangeEnd: Schema.Number },
  /** `ConsumeFork` took the command out of the draft: fork at this reply's run. */
  ConfirmedFork: { sourceThreadId: ThreadId, runId: RunId },
  /** `/clear` armed, or the composer let go of, a fresh session for the next message. */
  ChangedFreshSession: { armed: Schema.Boolean },
  /** apps/web's composerHasAttachments: the draft came to hold attachments, or no longer does. */
  ChangedAttachments: { present: Schema.Boolean },
  /** apps/web onPromptEdit: the user edited the message, not an answer to a question. */
  EditedPrompt: {},
  /** The draft came to name saved API keys, whose files keep it on this machine, or no longer does. */
  ChangedSavedKeys: { present: Schema.Boolean },
  SubmittedPrompt: {
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(UploadedAttachment)),
    /** Explicit provider options for the selected model, such as reasoning effort. */
    modelOptions: Schema.optional(Schema.Array(ModelOptionSelection)),
    /** The other `selectedModels`' explicit options, by their key, as last picked for each. */
    selectedModelOptions: Schema.optional(
      Schema.Record(Schema.String, Schema.Array(ModelOptionSelection)),
    ),
    /** How a send while a turn runs is delivered: queued after it, or steering it. */
    dispatchMode: Schema.optional(DispatchModeValue),
    /** Start a new provider session without earlier context (armed with /clear). */
    freshContext: Schema.optional(Schema.Boolean),
    /** Threads the prompt links to, sent as context records. */
    threadMentions: Schema.optional(Schema.Array(ThreadMention)),
    /** `composer.sendBackground`: start the thread but stay on the draft page. */
    background: Schema.optional(Schema.Boolean),
  },
  /**
   * A composer keybinding the parent owns: `composer.host`, `composer.cycleHost`,
   * `composer.workspace`, `composer.branch`, `composer.previousWorktree`,
   * `thread.editQueuedMessage`, `thread.steerQueuedMessage`.
   */
  PressedCommand: { command: Schema.String },
  /**
   * The prompt edited after a `Replace` request, sent in its place, with the replaced message's
   * attachments still kept (null for a text-only edit) and those added meanwhile.
   */
  SubmittedReplacement: {
    id: Schema.String,
    text: Schema.String,
    existing: Schema.NullOr(Schema.Array(UploadedAttachment)),
    attachments: Schema.Array(UploadedAttachment),
    threadMentions: Schema.Array(ThreadMention),
    annotations: Schema.Array(CitedContextRecord),
    replyTo: Schema.optional(ResponseContextRecord),
  },
  /** Answers `CheckRoom`: why the draft cannot take the files now, or null. */
  CheckedRoom: { error: Schema.NullOr(Schema.String) },
  CancelledReplacement: { id: Schema.String },
  RequestedStop: {},
  /** "Resume thread", or Enter in an empty draft, on a thread that `canResume`. */
  RequestedResume: {},
  /** "Restore branch" on the branch-change banner. */
  RequestedRestoreBranch: {},
  /** The branch-change banner was dismissed; apps/web keeps that for the session. */
  DismissedBranchMismatch: { key: Schema.String },
  /**
   * A handoff banner action: cancel ("Keep it here"), adopt ("Make it a normal thread"), open
   * ("Open on {machine}") or retry ("Try again", which opens the handoff dialog).
   */
  RequestedHandoff: { action: Schema.Literals(["cancel", "adopt", "open", "retry"]) },
  /** A failed handoff's notice was dismissed; apps/web keeps that in dismissedThreadHandoffsAtom. */
  DismissedHandoff: { handoffId: Schema.String },
  /** ArrowUp went past the oldest loaded prompt; load `promptHistoryEarlier`. */
  RequestedEarlierPrompts: {},
  /** `options` are the traits last chosen for the model, which it starts with. */
  SelectedModel: {
    provider: ProviderInstanceId,
    model: Schema.String,
    options: Schema.optional(Schema.Array(ModelOptionSelection)),
  },
  /** Shift-picked models to also start the prompt on, each in its own thread. */
  ToggledModelSelection: { provider: ProviderInstanceId, model: Schema.String },
  SelectedInteractionMode: { interactionMode: Schema.Literals(["default", "plan"]) },
  SelectedRuntimeMode: { runtimeMode: RuntimeModeValue },
  /** A file mention chip in the prompt, pressed to preview the file. */
  RequestedOpenFile: { path: Schema.String },
  /** A file link in the open question, which opens as a chat file link does. */
  RequestedOpenFileLink: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    isDirectory: Schema.Boolean,
  },
  /** A question's link to a file outside the workspace: its editor, or its folder with `reveal`. */
  RequestedOpenPath: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    reveal: Schema.Boolean,
  },
  /** A pull request chip in the prompt, pressed to open the pull request. */
  RequestedOpenChangeRequest: { url: Schema.String },
  /** The composer acted on `request`. */
  HandledRequest: { seq: Schema.Number },
  AnsweredQuestion: {
    requestId: RuntimeRequestId,
    answers: QuestionAnswers,
    /** Empty when no answer has files. */
    attachments: QuestionAttachments,
  },
  DismissedQuestion: { requestId: RuntimeRequestId },
});
export type ComposerEvents = typeof ComposerEvents.Type;

/**
 * Provider status keys dismissed this session. apps/web keeps a dismissal for the session, so every
 * composer reads the same Atom and another thread cannot bring a dismissed notice back.
 */
export const DismissedProviderStatuses = UiAtom.share(
  Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive),
  { name: "DismissedProviderStatuses", schema: Schema.Array(Schema.String) },
);

/** apps/web's Codex CLI notice dismissals on this device, under its key so both apps share them. */
export const StoredCodexCliNoticeDismissals = UiAtom.share(
  storedAtom("t3code:codex-cli-notice-dismissals", CodexCliNoticeDismissals, () => ({})),
  { name: "StoredCodexCliNoticeDismissals", schema: CodexCliNoticeDismissals },
);

/**
 * Prompt suggestions Escape dismissed, as `promptSuggestionKey` names them. apps/web keeps these for
 * the session across every composer, so a remounted one does not offer a dismissed suggestion again.
 */
export const DismissedPromptSuggestions = UiAtom.share(
  Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive),
  { name: "DismissedPromptSuggestions", schema: Schema.Array(Schema.String) },
);

export const promptSuggestionKey = (
  environmentId: string,
  threadId: string | undefined,
  text: string,
) => `${environmentId}\u0000${threadId ?? ""}\u0000${text}`;

/** The "Linked prompt ready" toast; the Toast provider's owner gives it the Replace draft action. */
export const LINKED_PROMPT_READY_TOAST_ID = "composer-linked-prompt-ready";

/** A thread's "Linked prompt ready" toast id, naming the thread its Replace draft action is for. */
export const linkedPromptReadyToastId = (scope: string | null) =>
  scope === null ? LINKED_PROMPT_READY_TOAST_ID : `${LINKED_PROMPT_READY_TOAST_ID}:${scope}`;

/** The thread key a "Linked prompt ready" toast is for; null for any other toast. */
export const parseLinkedPromptReadyToastId = (id: string) =>
  id.startsWith(`${LINKED_PROMPT_READY_TOAST_ID}:`)
    ? id.slice(LINKED_PROMPT_READY_TOAST_ID.length + 1)
    : null;
