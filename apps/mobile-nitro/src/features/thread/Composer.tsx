import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { useAtomValue } from "@effect/atom-react";
import {
  formatComposerModelMention,
  type ComposerModelMentionOccurrence,
} from "@t3tools/client-runtime/composer-model-mentions";
import {
  type ComposerTriggerSnapshot,
  continueComposerTrigger,
  sameComposerTrigger,
} from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import {
  isProviderSkillUserInvocable,
  providerSkillInstructions,
  resolveProviderSkillsForCwd,
  skillReloadRefresh,
} from "@t3tools/client-runtime/providerSkills";
import {
  atomCommandFailureMessage,
  executeAtomQuery,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  type ActiveTurnComposerAction,
  composerRunsDraftLocally,
  FORK_UNAVAILABLE,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type {
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { isBackgroundWorkRefusal } from "@t3tools/client-runtime/state/thread-execution";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/state/thread-outbox";
import { parseCodexFeedbackCommand } from "@t3tools/client-runtime/state/threads";
import {
  pastedTextDisposition,
  replaceTextSelection,
  wouldTextPasteExceedLimit,
  PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES,
} from "@t3tools/client-runtime/text-paste";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2PromptSuggestion } from "@t3tools/contracts/orchestrationV2";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  isInsideMarkdownCode,
  restoreAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  resolveComposerChipRange,
  type ComposerInlineToken,
} from "@t3tools/shared/composerInlineTokens";
import {
  type ComposerTrigger,
  isClearComposerCommand,
  isForkComposerCommand,
  isTriggerAtPromptStart,
  parseSideChatCommand,
  replaceTextRange,
} from "@t3tools/shared/composerTrigger";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { trimMessageText } from "@t3tools/shared/model";
import { msg } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import {
  memo,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View, type ViewRef } from "nitro-ui-renderer";

import { useIsSplitExpanded } from "../../navigation/splitView.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { useIOSChromePosture, usesLargeIOSComposerControls } from "../../ui/chromePosture.ts";

import { openModelPicker, useModelSummary, useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { isModelSelectionUnavailable } from "../modelPicker/modelOptions.ts";
import { ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
import type { DetailRoutes } from "../../routes.ts";
import {
  addPastedImages,
  addPastedTextAttachment,
  addVoiceRecording,
  attachmentSendBlockReason,
  type DraftAttachment,
  draftImportsPending,
  pickDraftAttachments,
  previewDraftAttachments,
  readDraftAttachments,
  removeDraftAttachment,
  restoreDraftAttachments,
  takeDraftAttachments,
  trackDraftImport,
  uploadAttachmentsForSend,
  useAttachmentUploadStatuses,
  useDraftAttachments,
  useDraftImportsPending,
} from "../../state/composerAttachments.ts";
import { discardAttachmentFiles } from "../../state/attachmentCache.ts";
import {
  clearComposerDraft,
  composerDraftContext,
  flushComposerDrafts,
  freshSessionAtom,
  keepUnsentMessage,
  queuedEditDraftKey,
  readComposerDraft,
  restoreComposerDraft,
  sentOverSuggestionAtom,
  setComposerDraftText,
  setFreshSessionPending,
  setKeepFullHistory,
  setSentOverSuggestion,
  useComposerDraftsReady,
} from "../../state/composerDrafts.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { getNativeVoice } from "../../state/voice.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { declineForSend } from "../../state/threadRequests.ts";
import {
  armLiveActivityForThread,
  composerDraftKey,
  endQueuedRunEdit,
  isCurrentQueuedRunEdit,
  keptQueuedEditAttachments,
  readQueuedEditAttachmentCount,
  removeQueuedRunEditAttachment,
  saveQueuedRunEdit,
  type ThreadRunControls,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
} from "../../state/threadRun.ts";
import { pendingReviewCommentsAtom, takeReviewComments } from "../../state/reviewComments.ts";
import { randomUUID } from "../../platform/native.ts";
import {
  editQueuedExistingMessage,
  endOfflineMessageEdit,
  enqueueExistingThreadMessage,
  hasQueuedExistingMessages,
  isOfflineEditSaving,
  isThreadOutboxStarted,
  offlineEditForThreadAtom,
  offlineEditSavingForThreadAtom,
  readOfflineEdit,
  setOfflineEditSaving,
  startThreadOutbox,
} from "../../state/threadOutbox.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  sendMessage,
} from "../../state/threads.ts";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerEditorState,
} from "../../ui/ComposerEditor.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { openAttachment } from "../files/openAttachment.ts";
import { AttachButton, AttachmentStrip, CompactAttachments } from "./AttachmentStrip.tsx";
import { confirmSecurePaste, storePastedKeys } from "./composerSecret.ts";
import { openComposerSecretSheet } from "./ComposerSecretSheet.tsx";
import { fillPendingSecretRequest } from "./AgentRequestCards.tsx";
import {
  pastedSecretReferenceFiles,
  pastedSecretsInEdit,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import {
  assistantCitationDraftWithinLimit,
  goToCitedMessage,
  openAssistantCitationSheet,
} from "./AssistantCitationSheet.tsx";
import { CompactBeforeSendControl, useCompactBeforeSend } from "./CompactBeforeSend.tsx";
import { composerChips } from "./composerChips.ts";
import { nextComposerTextSize } from "./composerTextSize.logic.ts";
import {
  ComposerCommandMenu,
  type ComposerMenuEdit,
  type ComposerMenuSettle,
  type ComposerSkillExpand,
  useComposerWorkspace,
} from "./ComposerCommandMenu.tsx";
import {
  sendCodexFeedback,
  startSideChat,
  useComposerLocalCommands,
} from "./composerLocalCommands.ts";
import { ComposerFeedback } from "./ComposerFeedback.tsx";
import { ComposerUsageLimits } from "./ComposerUsageLimits.tsx";
import { useDictation } from "./dictation.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import {
  type ComposerSendPresentation,
  FOLLOW_UP_ACTION_LABEL,
  FOLLOW_UP_ACTION_SUBTITLE,
} from "./sendPresentation.ts";
import { resolveComposerSendPresentation } from "./sendPresentation.ts";
import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useThreadContentInsets } from "./embedWidth.ts";
import { PendingUserInputCard, StopOverlay } from "./RequestCards.tsx";
import { useBarLineBeside } from "../../ui/bottomInsets.ts";

// apps/mobile's composer: a 44 pt row in a pill (48 pt on phone, 62 pt / r31 on iPad split).
const BUTTON = 44;
// About six lines before the draft scrolls inside the composer.
const MAX_INPUT_HEIGHT = 140;
// apps/mobile's body role; the inset centres one line on the 44 pt buttons.
const FONT_SIZE = 16;
const LINE_HEIGHT = 23;
const TEXT_INSET = (BUTTON - LINE_HEIGHT) / 2;
// Narrower than a few characters, the inline slot cannot tell a wrapped draft from a squeezed one.
const MIN_MEASURABLE_WIDTH = 3 * FONT_SIZE;
// An expanded draft's text clears the pill's rounded edge.
const EXPANDED_TEXT_INSET = 14;
const EDITOR_FILL_LAYOUT = { flex: 1 } as const;

type Selection = { readonly start: number; readonly end: number };

function triggerAt(
  text: string,
  selection: Selection | null,
  previous: ComposerTriggerSnapshot | null,
): ComposerTrigger | null {
  if (selection === null || selection.start !== selection.end) return null;
  const trigger = continueComposerTrigger({ previous, text, cursor: selection.end });
  return trigger !== null && !isInsideMarkdownCode(text, selection.end) ? trigger : null;
}

function RoundButton(props: {
  readonly icon: string;
  readonly title: string;
  readonly onPress: () => void;
  readonly filled: boolean;
  readonly large?: boolean;
  readonly enabled?: boolean;
  /** A spinner in place of the icon; presses do nothing. */
  readonly busy?: boolean;
  readonly tone?: "danger" | "secondary";
  /** A native menu over the button, opened by a long press. It takes the taps: give it `onPress`. */
  readonly menu?: React.ReactNode;
}) {
  const theme = useTheme();
  const busy = props.busy === true;
  const enabled = (props.enabled ?? true) && !busy;
  const danger = props.tone === "danger";
  const secondary = props.tone === "secondary";
  const sendSize = props.large ? 42 : 30;
  const sendIconSize = props.large ? 19 : 15;
  const iconSize = props.large ? 20 : 18;
  const layout = {
    width: props.filled && props.large ? 52 : BUTTON,
    height: BUTTON,
    justifyContent: "center",
    alignItems: "center",
  } as const;
  const content = (
    <>
      {props.filled || (secondary && !busy) ? (
        <View
          layout={{
            width: sendSize,
            height: sendSize,
            justifyContent: "center",
            alignItems: "center",
            ...(secondary ? { borderWidth: 1 } : {}),
          }}
          style={{
            ...(secondary ? { borderColor: theme.secondaryFillBorder } : {}),
            background:
              !enabled && !busy
                ? theme.composerSendDisabled
                : danger
                  ? theme.dangerBackground
                  : secondary
                    ? theme.secondaryFill
                    : theme.primary,
            cornerRadius: sendSize / 2,
          }}
        >
          {busy ? (
            <ActivityIndicator layout={{ width: sendIconSize, height: sendIconSize }} />
          ) : (
            <Icon
              name={props.icon}
              size={sendIconSize}
              color={
                !enabled
                  ? theme.tertiary
                  : danger
                    ? theme.danger
                    : secondary
                      ? theme.secondaryFillForeground
                      : theme.primaryForeground
              }
            />
          )}
        </View>
      ) : busy ? (
        <ActivityIndicator layout={{ width: iconSize, height: iconSize }} />
      ) : (
        <Icon
          name={props.icon}
          size={iconSize}
          color={enabled ? theme.foreground : theme.tertiary}
        />
      )}
    </>
  );
  // The menu's native button covers this one and takes its taps. Android shows a parent's
  // recognizer every touch its children take, so a Pressable here would press a second time.
  if (props.menu) {
    return (
      <View layout={layout}>
        {content}
        {props.menu}
      </View>
    );
  }
  return (
    <Pressable
      onPress={() => {
        if (enabled) props.onPress();
      }}
      accessibilityTitle={props.title}
      layout={layout}
    >
      {content}
    </Pressable>
  );
}

/** Send, with apps/mobile's long-press menu of follow-up modes while a turn runs. */
function SendButton(props: {
  readonly presentation: ComposerSendPresentation;
  readonly large?: boolean;
  readonly enabled: boolean;
  readonly busy?: boolean;
  readonly onSend: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const m = useMessages();
  const { presentation } = props;
  const actions = [presentation.action, presentation.alternate].filter(
    (action): action is ActiveTurnComposerAction => action !== null,
  );
  return (
    <RoundButton
      icon={presentation.icon}
      title={presentation.label}
      onPress={() => props.onSend()}
      filled
      large={props.large}
      enabled={props.enabled}
      busy={props.busy}
      menu={
        props.enabled && props.busy !== true && presentation.alternate !== null ? (
          <MenuOverlay
            accessibilityTitle={m(msg("Choose how to send this message"))}
            items={actions.map((action) => ({
              id: action,
              title: m(FOLLOW_UP_ACTION_LABEL[action]),
              subtitle: m(FOLLOW_UP_ACTION_SUBTITLE[action]),
              group: "",
              on: action === presentation.action,
            }))}
            onSelect={(id) => props.onSend(id as ActiveTurnComposerAction)}
            onPress={() => props.onSend()}
          />
        ) : null
      }
    />
  );
}

/** apps/mobile's surface: untinted glass on iOS; elevated card surface + border on Android. */
function ComposerSurface(props: { readonly radius: number; readonly children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View
      style={{
        cornerRadius: props.radius,
        ...(Platform.OS === "android"
          ? {
              background: theme.composerSurface,
              borderWidth: 1,
              borderColor: theme.composerBorder,
            }
          : {
              boxShadow: [{ offsetX: 0, offsetY: 6, blurRadius: 28, color: theme.composerShadow }],
            }),
      }}
    >
      <View style={{ cornerRadius: props.radius }} layout={{ overflow: "hidden" }}>
        {/* Rounded itself so UIKit draws the glass rim along the pill; a square glass
            clipped by its parent loses the rim and reads as a flat fill. */}
        {Platform.OS === "android" ? null : (
          <LiquidGlassView
            interactive={false}
            isUserInteractionEnabled={false}
            style={{ cornerRadius: props.radius }}
            layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          />
        )}
        {props.children}
      </View>
    </View>
  );
}

const LEVEL_PILL_WIDTH = 160;
const LEVEL_PILL_HEIGHT = 36;
// Clears the native scroll-to-latest button: on iOS it is centered in the 50 points above the composer.
const LEVEL_PILL_GAP = 60;
const LEVEL_PILL_BAR_HEIGHT = 20;
const WAVEFORM_BAR_WIDTH = 3;
const WAVEFORM_BAR_GAP = 2;
const WAVEFORM_BAR_STEP = WAVEFORM_BAR_WIDTH + WAVEFORM_BAR_GAP;
const WAVEFORM_BAR_MIN_HEIGHT = 3;
const LEVEL_PILL_BARS = Math.floor((LEVEL_PILL_WIDTH + WAVEFORM_BAR_GAP) / WAVEFORM_BAR_STEP);

/** Floats above the composer so its height doesn't change the conversation's inset. */
function DictationLevelPill(props: { readonly levels: ReadonlyArray<number> }) {
  const theme = useTheme();
  const barStyle = { background: theme.secondary, cornerRadius: WAVEFORM_BAR_WIDTH / 2 };
  const maxDelta = LEVEL_PILL_BAR_HEIGHT - WAVEFORM_BAR_MIN_HEIGHT;
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{
        position: "absolute",
        left: 0,
        right: 0,
        top: -(LEVEL_PILL_HEIGHT + LEVEL_PILL_GAP),
        alignItems: "center",
      }}
    >
      <ComposerSurface radius={LEVEL_PILL_HEIGHT / 2}>
        <View
          layout={{
            width: LEVEL_PILL_WIDTH,
            height: LEVEL_PILL_HEIGHT,
            marginLeft: 12,
            marginRight: 12,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          {props.levels.slice(-LEVEL_PILL_BARS).map((value, index) => (
            <View
              // Bars are positional: index is the slot, its height the level shifting through it.
              // oxlint-disable-next-line react/no-array-index-key
              key={index}
              layout={{
                width: WAVEFORM_BAR_WIDTH,
                height: WAVEFORM_BAR_MIN_HEIGHT + value * maxDelta,
              }}
              style={barStyle}
            />
          ))}
        </View>
      </ComposerSurface>
    </View>
  );
}

/** A line above the composer, as apps/mobile's floating notices; `onDismiss` adds its close button. */
function ComposerNotice(props: {
  readonly icon: string;
  readonly text: string;
  readonly detail?: string;
  readonly tone?: "danger";
  readonly onDismiss?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.tone === "danger" ? theme.danger : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 16,
        paddingRight: props.onDismiss ? 4 : 16,
      }}
    >
      <Icon name={props.icon} size={12} color={color} />
      <View layout={{ flex: 1, gap: 2, paddingTop: 4, paddingBottom: 4 }}>
        <Text fontSize={12} color={color}>
          {props.text}
        </Text>
        {props.detail ? (
          <Text fontSize={11} color={theme.tertiary} numberOfLines={2}>
            {props.detail}
          </Text>
        ) : null}
      </View>
      {props.onDismiss ? (
        <Pressable
          onPress={props.onDismiss}
          accessibilityTitle={m(msg("Dismiss message"))}
          layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      ) : null}
    </View>
  );
}

function ModelChip(props: {
  readonly threadRef: ScopedThreadRef;
  readonly compact: boolean;
  readonly summary: ReturnType<typeof useModelSummary>;
}) {
  const theme = useTheme();
  const { summary } = props;
  const title = summary.effortLabel ? `${summary.label} · ${summary.effortLabel}` : summary.label;
  return (
    <Pressable
      onPress={() => openModelPicker(props.threadRef)}
      accessibilityTitle={
        !props.compact
          ? undefined
          : summary.badge?.showBadge
            ? `${title}, ${summary.badge.displayName}`
            : title
      }
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: BUTTON,
        paddingLeft: 6,
        paddingRight: 6,
        // Only the spelled-out label truncates; shrinking the icon-only chip would clip it.
        flexShrink: props.compact ? 0 : 1,
        minWidth: 0,
      }}
    >
      {summary.driver === null ? null : (
        <ProviderInstanceIcon
          driver={summary.driver}
          iconUrl={summary.iconUrl}
          displayName={summary.badge?.displayName ?? ""}
          accentColor={summary.badge?.accentColor}
          badgeText={summary.badge?.initials}
          showBadge={summary.badge?.showBadge === true}
          surfaceColor={theme.composerSurface}
          size={16}
        />
      )}
      {props.compact ? null : (
        <Text
          fontSize={13}
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          ellipsizeMode="tail"
          layout={{ flexShrink: 1 }}
        >
          {title}
        </Text>
      )}
      <Icon name="chevron.down" size={10} color={theme.secondary} />
    </Pressable>
  );
}

// Dictation can outlive the composer that started it and finish in a reopened thread.
const draftLoaders = new Map<
  string,
  {
    /** The draft in the editor: the thread's, or that of a queued message being edited. */
    readonly draftKey: string;
    readonly replace: (text: string, start?: number, end?: number) => void;
    readonly selection: RefObject<Selection | null>;
    readonly editor: RefObject<ComposerEditorHandle | null>;
  }
>();
const citationInserters = new Map<string, (citation: AssistantCitation) => boolean>();

const draftKeyOf = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** Puts `text` in the thread's composer if that shows the draft now, else in the saved draft. */
function writeDraft(composerKey: string, draftKey: string, text: string) {
  const loader = draftLoaders.get(composerKey);
  if (loader?.draftKey === draftKey) loader.replace(text);
  else setComposerDraftText(draftKey, text);
}

function hasQueuedDictationSend(key: string) {
  return globalVoiceSession.getSnapshot().pendingSend?.ownerKey === key;
}

export function useComposerQuoteLocked(ref: ScopedThreadRef) {
  const key = draftKeyOf(ref);
  return useSyncExternalStore(globalVoiceSession.subscribe, () => hasQueuedDictationSend(key));
}

/** Puts `text` in the thread's composer now if it is on screen, else its saved draft. */
export function queueComposerDraft(
  ref: ScopedThreadRef,
  text: string,
  mode: "replace" | "append" = "replace",
): void {
  const key = draftKeyOf(ref);
  // Callers build `text` from the thread's draft, which a composer editing a queued message is not showing.
  if (composerDraftKey(ref) !== key) {
    setComposerDraftText(key, text);
    return;
  }
  if (mode === "replace") globalVoiceSession.cancel(key);
  writeDraft(key, key, text);
}

/** Inserts an assistant citation chip into the thread's composer and focuses it. */
export function insertComposerCitation(ref: ScopedThreadRef, citation: AssistantCitation): boolean {
  const key = draftKeyOf(ref);
  if (hasQueuedDictationSend(key)) return false;
  const inserter = citationInserters.get(key);
  if (inserter) return inserter(citation);
  const current = readComposerDraft(key).text;
  const prefix = leadingBoundary(current, current.length);
  const next = `${current}${prefix}${serializeAssistantCitation(citation)} `;
  if (!assistantCitationDraftWithinLimit(next)) return false;
  setComposerDraftText(key, next);
  return true;
}

/** The thread's glass composer: a growing multi-line draft, dictation and send. */
export const Composer = memo(function Composer(props: {
  readonly threadRef: ScopedThreadRef;
  readonly bottomInset: number;
  /**
   * Sends somewhere other than the thread (a new-thread draft); resolves an error or null. The
   * attachments are not uploaded yet, and on null their files belong to the receiver.
   */
  readonly onSend?: (
    text: string,
    attachments: ReadonlyArray<DraftAttachment>,
    /** The records the text's mention chips name. */
    context: OrchestrationMessageContext | undefined,
  ) => Promise<string | null>;
  readonly placeholder?: string;
  /** True when the thread's workspace folder is missing; blocks sending new messages. */
  readonly workspaceMissing?: boolean;
  /** Shown above the draft, like apps/mobile's new-task context controls. */
  readonly accessory?: React.ReactNode;
  readonly onFocusChange?: (focused: boolean) => void;
  /** Runs on each edit of the message. */
  readonly onEdit?: () => void;
  /** An existing thread's run: Stop, Resume, the send-mode menu and approvals a send declines. */
  readonly run?: {
    readonly controls: ThreadRunControls;
    readonly userInput: ThreadPendingUserInput | null;
    /** Approvals a send declines first (none while a question is open). */
    readonly approvals: ReadonlyArray<ThreadPendingApproval>;
    readonly onStop: () => void;
    readonly onResume: () => Promise<void>;
    /** Background work refused a send, whose error says to press Stop. */
    readonly onBackgroundWorkRefusal: () => void;
    /** The provider's predicted next prompt; a space typed into the empty composer inserts it. */
    readonly promptSuggestion: OrchestrationV2PromptSuggestion | null;
  };
}) {
  const theme = useTheme();
  const { uiFonts } = useAppearanceTypography();
  const m = useMessages();
  const sides = useThreadContentInsets();
  const splitExpanded = useIsSplitExpanded();
  const barLine = useBarLineBeside();
  const chromePosture = useIOSChromePosture();
  const usesLargeControls =
    Platform.OS === "ios" && usesLargeIOSComposerControls(chromePosture, splitExpanded);
  // apps/mobile's useComposerChrome: 9 pt around the large row, 2 pt above and below the regular one.
  const minHeight = usesLargeControls ? 62 : 48;
  const rowPadding = usesLargeControls ? 9 : 0;
  const rowPaddingVertical = usesLargeControls ? 9 : 2;
  const pillRadius = minHeight / 2;
  // Matches apps/mobile's ComposerSurface: align large controls with iPad/Duo portrait sidebar picker.
  const duoPortraitOffset = chromePosture === "duo-unfolded-portrait" ? -3 : 0;
  const composerBottom =
    Platform.OS === "ios"
      ? Math.max(
          0,
          (usesLargeControls
            ? Math.max(props.bottomInset, 12) + 2
            : // apps/mobile's COMPOSER_BOTTOM_GUTTER. The folded Duo's native inset still drops the resting
              // composer level with its rail, so there this only shows above the keyboard.
              Math.max(props.bottomInset, 12) +
              (chromePosture === "phone" || chromePosture === "duo-folded" ? 6 : 0)) +
            duoPortraitOffset,
        )
      : barLine !== undefined
        ? // Level with the tab bar at the bottom of the split's sidebar: both 48 dp tall around one center.
          barLine + 2
        : props.bottomInset + 8;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const editor = useRef<ComposerEditorHandle | null>(null);
  const pillRow = useRef<ViewRef | null>(null);
  const composerKey = draftKeyOf(props.threadRef);
  const queuedEdit = useQueuedRunEdit(props.run ? props.threadRef : null);
  const offlineEdit = useAtomValue(offlineEditForThreadAtom(composerKey));
  // A queued message is edited in a draft of its own, so the thread's unsent one comes back after.
  const draftKey =
    offlineEdit !== null
      ? queuedEditDraftKey(composerKey, offlineEdit.messageId)
      : queuedEdit === null
        ? composerKey
        : queuedEditDraftKey(composerKey, queuedEdit.runId);
  const [draft, setDraft] = useState(() => readComposerDraft(draftKey).text);
  const draftRef = useRef(draft);
  // Null once this composer unmounts, so a save that finishes later leaves the draft alone.
  const latestDraftKey = useRef<string | null>(draftKey);
  useLayoutEffect(() => {
    latestDraftKey.current = draftKey;
    return () => {
      latestDraftKey.current = null;
    };
  });
  const selection = useRef<Selection | null>(null);
  const trackedTrigger = useRef<{
    readonly draftKey: string;
    readonly snapshot: ComposerTriggerSnapshot;
  } | null>(null);
  // Changes only when the `/`, `$` or `@` word under the caret does, not on every keystroke.
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [usageOpenedAt, setUsageOpenedAt] = useState<number | null>(null);
  const [resuming, setResuming] = useState(false);
  const [uploading, setUploading] = useState(false);
  // The handed-off text stays visible; this keeps it from being sent again or edited into the
  // stored draft, which the opened thread's composer reads.
  const [handingOff, setHandingOff] = useState(false);
  const [sendInFlight, setSendInFlight] = useState(false);
  const sendInFlightRef = useRef(false);
  const { followUpBehavior, composerEnterBehavior, rawAudioEnabled, dictationEnabled } =
    useAtomValue(preferencesAtom);
  // The draft's fitted text height, whether it has its own row above the controls (apps/mobile's
  // expanded editor), and the width it had inline, so a draft that fits there collapses again.
  const [textSize, setTextSize] = useState({
    height: LINE_HEIGHT,
    expanded: false,
    inlineWidth: 0,
  });
  const savingEdit = useQueuedRunEditSaving(props.threadRef);
  const savingOfflineEdit = useAtomValue(offlineEditSavingForThreadAtom(composerKey));
  const savingAnyEdit = savingEdit || savingOfflineEdit;
  // Resolved once and shared, so the command menu and its hooks don't each subscribe again.
  const picks = useThreadPicks(props.threadRef);
  const local = useComposerLocalCommands(props.threadRef, props.run !== undefined, picks);
  const { project, cwd } = useComposerWorkspace(props.threadRef, props.run !== undefined, picks);
  // What the draft's `$skill` and `model:` mentions chip as.
  const skillLabels = useMemo(
    () =>
      new Map(
        (local.provider ? resolveProviderSkillsForCwd(local.provider, cwd) : [])
          .filter(isProviderSkillUserInvocable)
          .map((skill) => [skill.name, skill.displayName?.trim() || skill.name] as const),
      ),
    [local.provider, cwd],
  );
  const modelLabels = useMemo(
    () =>
      new Map(
        picks.options.map(
          (option) =>
            [
              formatComposerModelMention(option.selection.instanceId, option.selection.model),
              option.label,
            ] as const,
        ),
      ),
    [picks.options],
  );
  const locale = useFormattingLocale();
  const inlineTokens = useRef<ReadonlyArray<ComposerInlineToken>>([]);
  const modelTokens = useRef<ReadonlyArray<ComposerModelMentionOccurrence>>([]);
  const chipsFor = (text: string) => {
    const result = composerChips({
      text,
      records: readComposerDraft(draftKey).records,
      skillLabels,
      modelLabels,
      theme,
      previous: inlineTokens.current,
      previousModels: modelTokens.current,
      resolve: m,
      locale,
    });
    inlineTokens.current = result.inlineTokens;
    modelTokens.current = result.models;
    return result.chips;
  };
  const chipInputsKey = useMemo(
    () => `${[...skillLabels].join()}\u0000${[...modelLabels].join()}`,
    [skillLabels, modelLabels],
  );
  const latestChipsFor = useRef(chipsFor);
  useLayoutEffect(() => {
    latestChipsFor.current = chipsFor;
  });
  // The native editor holds chips drawn from labels and colors that can load after its text.
  useEffect(() => {
    const text = draftRef.current;
    if (text === "" && inlineTokens.current.length === 0 && modelTokens.current.length === 0) {
      return;
    }
    editor.current?.setChips(text, latestChipsFor.current(text));
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- re-chips only when those change
  }, [chipInputsKey, theme, m, locale]);

  const track = (text: string, range: Selection | null) => {
    selection.current = range;
    const previous =
      trackedTrigger.current?.draftKey === draftKey ? trackedTrigger.current.snapshot : null;
    const next = triggerAt(text, range, previous);
    trackedTrigger.current = {
      draftKey,
      snapshot: { text, cursor: range?.end ?? 0, trigger: next },
    };
    setTrigger((current) => (sameComposerTrigger(current, next) ? current : next));
  };

  const showDraft = (text: string, selectionStart = text.length, selectionEnd = selectionStart) => {
    draftRef.current = text;
    track(text, { start: selectionStart, end: selectionEnd });
    setDraft(text);
    setComposerDraftText(draftKey, text);
    if (text === "") setTextSize((size) => ({ ...size, expanded: false }));
    editor.current?.setDocument({ text, selectionStart, selectionEnd }, chipsFor(text));
  };
  // A send can end after this composer closed, or while it shows another draft, such as a queued
  // message being edited. Then the text goes where the draft is now.
  const replaceDraft: typeof showDraft = (text, ...range) => {
    if (latestDraftKey.current === draftKey) showDraft(text, ...range);
    else writeDraft(composerKey, draftKey, text);
  };
  // The text and the mention records it named both leave with a send.
  const clearDraft = () => {
    replaceDraft("");
    clearComposerDraft(draftKey);
  };
  // Restore records before replacing the draft so chip sync resolves them instead of marking them unavailable.
  const restoreDraft = (
    text: string,
    records: ReadonlyArray<ComposerContextRecord>,
    attachmentsToRestore: ReadonlyArray<DraftAttachment> = [],
    restoreReviewComments?: () => void,
  ) => {
    Atom.batch(() => {
      restoreComposerDraft(draftKey, text, records);
      if (attachmentsToRestore.length > 0) {
        restoreDraftAttachments(draftKey, environmentId, attachmentsToRestore);
      }
      restoreReviewComments?.();
    });
    replaceDraft(readComposerDraft(draftKey).text);
  };

  const latestMenuEdit = useRef<ComposerMenuEdit>(() => false);
  useLayoutEffect(() => {
    latestMenuEdit.current = (menuTrigger, replacement, expectedDraftKey) => {
      if (
        expectedDraftKey !== undefined &&
        (draftKey !== expectedDraftKey ||
          !navigation.isFocused() ||
          menuTrigger !== trigger ||
          !sameComposerTrigger(
            triggerAt(
              draftRef.current,
              selection.current,
              trackedTrigger.current?.draftKey === draftKey
                ? trackedTrigger.current.snapshot
                : null,
            ),
            menuTrigger,
          ))
      )
        return false;
      const result = replaceTextRange(
        draftRef.current,
        menuTrigger.rangeStart,
        menuTrigger.rangeEnd,
        replacement,
      );
      replaceDraft(result.text, result.cursor);
      return true;
    };
  });
  const [menuEdit] = useState(() => {
    const edit: ComposerMenuEdit = (...args) => latestMenuEdit.current(...args);
    return edit;
  });

  const [menuSettle] = useState(() => {
    const settle: ComposerMenuSettle = (from, to) => {
      const tracked = trackedTrigger.current;
      if (tracked === null || !sameComposerTrigger(tracked.snapshot.trigger, from)) return;
      trackedTrigger.current = { ...tracked, snapshot: { ...tracked.snapshot, trigger: to } };
      setTrigger(to);
    };
    return settle;
  });

  const latestReplaceDraft = useRef(replaceDraft);
  useLayoutEffect(() => {
    latestReplaceDraft.current = replaceDraft;
  });

  // A composer that opened before the saved drafts were read takes its own once they are.
  const draftsReady = useComposerDraftsReady();
  useEffect(() => {
    if (!draftsReady || draftRef.current !== "") return;
    const saved = readComposerDraft(draftKey).text;
    if (saved !== "") latestReplaceDraft.current(saved);
  }, [draftsReady, draftKey]);
  // The native editor holds its own text, so it takes the other draft's when an edit opens or ends.
  const shownDraftKey = useRef(draftKey);
  useLayoutEffect(() => {
    if (shownDraftKey.current === draftKey) return;
    shownDraftKey.current = draftKey;
    latestReplaceDraft.current(readComposerDraft(draftKey).text);
  }, [draftKey]);
  const environmentId = props.threadRef.environmentId;
  const freshSession = useAtomValue(freshSessionAtom(composerKey));
  const sentOverSuggestionRunId = useAtomValue(sentOverSuggestionAtom(composerKey));
  const connected = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (presentation) => presentation?.connection.phase === "connected",
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const operateDenied = connected && !canOperate;
  const modelUnavailable =
    connected && isModelSelectionUnavailable(picks.config, picks.selection, picks.projectId);
  const attachments = useDraftAttachments(draftKey);
  const [loadingPaste, setLoadingPaste] = useState(false);
  const loadingPasteRef = useRef(false);
  const importsPending = useDraftImportsPending(draftKey) || loadingPaste;
  // A keyboard submit can arrive before React sees an import start or the new attachments.
  const attachmentsCurrent = () =>
    !loadingPasteRef.current &&
    !draftImportsPending(draftKey) &&
    readDraftAttachments(draftKey) === attachments;
  const uploadStatuses = useAttachmentUploadStatuses();
  const supportsFiles = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.fileAttachments !== undefined,
  );
  const supportsPastedSecretFiles = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.pastedSecretFiles === true,
  );
  const mayStorePastedSecret = useAtomValue(
    serverEnvironment.storePastedSecret.permissionAtom(environmentId),
  );
  const canAddSecret = canOperate && mayStorePastedSecret && supportsPastedSecretFiles;
  const latestAddSecret = useRef(() => {});
  useLayoutEffect(() => {
    // The sheet is async; the reference goes where the caret was if the draft is unchanged.
    latestAddSecret.current = () => {
      const key = draftKey;
      const captured = draftRef.current;
      const at = Math.min(selection.current?.start ?? captured.length, captured.length);
      openComposerSecretSheet({
        environmentId,
        threadId: props.threadRef.threadId,
        takenNames: pastedSecretReferenceFiles(captured).map((ref) => ref.name),
        onAdded: (reference) => {
          if (latestDraftKey.current !== key) return;
          const current = draftRef.current;
          const position = current === captured ? at : current.length;
          const text = `${leadingBoundary(current, position)}${reference} `;
          latestReplaceDraft.current(
            current.slice(0, position) + text + current.slice(position),
            position + text.length,
          );
        },
      });
    };
  });
  const [addSecret] = useState(() => () => latestAddSecret.current());
  const securingPaste = useRef(false);
  // While pasted keys save, the draft holds neither the key nor its reference; sending waits.
  const [savingPaste, setSavingPaste] = useState(false);
  const offerToSecurePastedKeys = (previous: string, next: string) => {
    if ((!canAddSecret && !canOperate) || securingPaste.current) return;
    const paste = pastedSecretsInEdit(previous, next);
    if (paste === null) return;
    const key = draftKey;
    const [only] = paste.secrets;
    // A lone key answers the agent's pending request, as on web, and leaves the draft as it was.
    if (
      canOperate &&
      only !== undefined &&
      paste.secrets.length === 1 &&
      paste.text === "" &&
      fillPendingSecretRequest(environmentId, props.threadRef.threadId, only.value, () => {
        // Taken only once the request is confirmed; a cancelled one leaves the paste as typed.
        if (latestDraftKey.current !== key || draftRef.current !== next) return;
        latestReplaceDraft.current(next.slice(0, paste.start) + next.slice(paste.end), paste.start);
      })
    ) {
      return;
    }
    if (!canAddSecret) return;
    securingPaste.current = true;
    void confirmSecurePaste(paste)
      .then(async (confirmed) => {
        // An edit made while the alert was up leaves the paste as typed.
        if (!confirmed || latestDraftKey.current !== key || draftRef.current !== next) return;
        const removed = next.slice(0, paste.start) + paste.text + next.slice(paste.end);
        const caret = paste.start + paste.text.length;
        latestReplaceDraft.current(removed, caret);
        setSavingPaste(true);
        const references = await storePastedKeys({
          environmentId,
          threadId: props.threadRef.threadId,
          paste,
          draft: removed,
        }).finally(() => setSavingPaste(false));
        if (references.length === 0 || latestDraftKey.current !== key) return;
        const current = draftRef.current;
        const position = current === removed ? caret : current.length;
        const text = `${leadingBoundary(current, position)}${references.join(" ")} `;
        latestReplaceDraft.current(
          current.slice(0, position) + text + current.slice(position),
          position + text.length,
        );
      })
      .finally(() => {
        securingPaste.current = false;
      });
  };

  const keptAttachments = queuedEdit === null ? [] : keptQueuedEditAttachments(queuedEdit, draft);
  const maxAudioBytes = picks.config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const summary = useModelSummary(picks.current, picks.selection);
  const acceptsAudio =
    dictationEnabled && maxAudioBytes !== undefined && picks.current?.supportsAudioInput === true;
  const canEdit = !uploading && !savingAnyEdit && !handingOff;
  const dictation = useDictation({
    disabled: !canEdit,
    ownerKey: composerKey,
    recordingHandler:
      acceptsAudio && rawAudioEnabled
        ? (path, { signal, durationMillis }) =>
            addVoiceRecording({
              key: composerDraftKey(props.threadRef),
              environmentId,
              path,
              driver: picks.current?.driver,
              durationMillis,
              capabilities: picks.config?.environment.capabilities,
              selectableModels: picks.options,
              decode: () => getNativeVoice().decodeRecording(path),
              signal,
              maxBytes: maxAudioBytes,
              existingCount: keptAttachments.length,
            })
        : null,
    label: props.run !== undefined ? m(msg("Thread")) : m(msg("New thread")),
    readDraft: () => {
      const loader = draftLoaders.get(composerKey);
      const live = loader?.editor.current?.readDocument();
      const text = live?.text ?? readComposerDraft(composerDraftKey(props.threadRef)).text;
      return {
        ownerKey: composerKey,
        text,
        selection: live
          ? { start: live.selectionStart, end: live.selectionEnd }
          : (loader?.selection.current ?? {
              start: text.length,
              end: text.length,
            }),
      };
    },
    commitDraft: (text, nextSelection) => {
      const loader = draftLoaders.get(composerKey);
      if (loader) {
        loader.replace(text, nextSelection.start, nextSelection.end);
      } else {
        setComposerDraftText(composerDraftKey(props.threadRef), text);
      }
    },
  });
  const editable = canEdit && !dictation.sendQueued && !savingPaste;

  const latestSkillExpand = useRef<ComposerSkillExpand>(() => {});
  const latestSkillInsert = useRef<
    (input: {
      readonly key: string;
      readonly cwd: string;
      readonly text: string;
      readonly trigger: ComposerTrigger;
      readonly instructions: string | null;
    }) => void
  >(() => {});
  useLayoutEffect(() => {
    latestSkillExpand.current = (menuTrigger, skillPath) => {
      if (cwd === null || draftImportsPending(draftKey)) return;
      const key = draftKey;
      const text = draftRef.current;
      void trackDraftImport(key, async () => {
        const result = await executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.readFile({
            environmentId,
            input: { cwd, relativePath: skillPath },
          }),
          { refresh: true, signal: AbortSignal.timeout(15_000) },
        );
        latestSkillInsert.current({
          key,
          cwd,
          text,
          trigger: menuTrigger,
          instructions: result._tag === "Success" ? providerSkillInstructions(result.value) : null,
        });
      });
    };
    // Only the draft, caret and checkout the read started from take its result.
    latestSkillInsert.current = (input) => {
      const range = selection.current;
      if (
        !editable ||
        draftLoaders.get(composerKey)?.selection !== selection ||
        input.key !== draftKey ||
        input.cwd !== cwd ||
        draftRef.current !== input.text ||
        range?.start !== input.trigger.rangeEnd ||
        range.end !== input.trigger.rangeEnd
      )
        return;
      if (input.instructions === null) {
        void showAlert(
          m(
            msg(
              "Couldn't insert skill instructions. Choose a complete, readable local skill file.",
            ),
          ),
          "",
        );
        return;
      }
      const result = replaceTextRange(
        input.text,
        input.trigger.rangeStart,
        input.trigger.rangeEnd,
        `${input.instructions}\n`,
      );
      if (!assistantCitationDraftWithinLimit(result.text)) {
        void showAlert(
          m(
            msg(
              "These skill instructions would make the message too long to send. Shorten the draft or choose a shorter skill.",
            ),
          ),
          "",
        );
        return;
      }
      replaceDraft(result.text, result.cursor);
    };
  });
  const [menuExpandSkill] = useState(() => {
    const expand: ComposerSkillExpand = (menuTrigger, skillPath) =>
      latestSkillExpand.current(menuTrigger, skillPath);
    return expand;
  });
  const showingAudioHint = useRef(false);
  const startVoiceInput = async () => {
    if (showingAudioHint.current) return;
    if (!acceptsAudio || rawAudioEnabled !== null) return dictation.start();
    showingAudioHint.current = true;
    try {
      void savePreferences({ rawAudioEnabled: false }).catch(() => {});
      const choice = await showAlert(
        m(msg("Raw audio")),
        m(msg("This model accepts audio. You can turn on raw audio in Voice settings.")),
        [
          { title: m(msg("Cancel")), style: "cancel" },
          { title: m(msg("Voice settings")) },
          { title: m(msg("Start dictation")) },
        ],
      );
      if (choice === 1) openAppLink({ kind: "settings", screen: { name: "Voice" } });
      if (choice === 2) dictation.start();
    } finally {
      showingAudioHint.current = false;
    }
  };
  const phase = dictation.state.phase;
  const recording = phase === "recording";
  const transcribing = phase === "transcribing" || phase === "post-processing";
  const dictating = phase === "preparing" || phase === "recording" || transcribing;
  const dictationBusy = phase === "preparing" || transcribing;
  const attachmentBlock = attachmentSendBlockReason(
    environmentId,
    [...keptAttachments.map(({ id }) => ({ id })), ...attachments],
    uploadStatuses,
  );
  const reviewCommentCount = useAtomValue(pendingReviewCommentsAtom(props.threadRef), (comments) =>
    props.run === undefined ? 0 : comments.length,
  );
  const hasContent =
    draft.trim() !== "" ||
    attachments.length > 0 ||
    keptAttachments.length > 0 ||
    offlineEdit !== null ||
    (queuedEdit === null && reviewCommentCount > 0);
  const workspaceBlocked =
    props.workspaceMissing === true && queuedEdit === null && offlineEdit === null;
  const sendBlocked =
    workspaceBlocked || attachmentBlock !== null || operateDenied || modelUnavailable;
  const sendOpen = !sendBlocked && !importsPending && canEdit && !sendInFlight && !savingPaste;
  const canSend = hasContent && sendOpen && !dictating;
  // Send stops the microphone. Check the draft again once the recording or transcript lands.
  const canSendDictation =
    sendOpen && (recording || (transcribing && !dictation.rawAudio)) && !dictation.sendQueued;
  const controls = props.run?.controls;
  const redirectsApproval = (props.run?.approvals.length ?? 0) > 0;
  // Local commands never queue or steer.
  const draftRunsLocally = composerRunsDraftLocally({
    text: draft,
    holdsOnlyText: attachments.length === 0,
    sideChat: props.run !== undefined && props.onSend === undefined && !redirectsApproval,
    usageLimits: local.offersUsageLimits,
    codexFeedback: local.codexFeedback && !redirectsApproval,
    fork: local.handlesFork,
    freshSession: local.offersFreshSession && !redirectsApproval,
  });
  const presentation = resolveComposerSendPresentation(
    {
      editingQueuedMessage: queuedEdit !== null || offlineEdit !== null,
      running: controls?.busy === true && !draftRunsLocally,
      canSteer: controls?.canSteer === true,
      followUpBehavior: redirectsApproval ? "steer" : followUpBehavior,
      deliveryDeferred: !draftRunsLocally && (!connected || (controls?.queuedCount ?? 0) > 0),
    },
    m,
  );
  const empty = !hasContent;
  const onStop = props.run?.controls.interruptibleRunId != null ? props.run.onStop : null;
  const showStop =
    empty && onStop !== null && queuedEdit === null && offlineEdit === null && !dictating;
  const showResume =
    empty &&
    !showStop &&
    !workspaceBlocked &&
    queuedEdit === null &&
    offlineEdit === null &&
    controls?.canResume === true;
  const compaction = useCompactBeforeSend(props.threadRef, composerKey, {
    enabled:
      props.run !== undefined &&
      props.onSend === undefined &&
      connected &&
      queuedEdit === null &&
      offlineEdit === null &&
      !showResume &&
      !(freshSession && local.offersFreshSession),
    selection: picks.selection,
    config: picks.config,
    idle: controls?.busy !== true && (controls?.queuedCount ?? 0) === 0,
  });

  // Attachments upload with their progress in the strip, then leave the draft with the text.
  const performSend = async (
    followUp: ActiveTurnComposerAction | undefined,
    sending: typeof attachments,
    typed: string,
    text: string,
    records: ReturnType<typeof composerDraftContext>,
    sendingReviewCommentIds: NonNullable<Parameters<typeof takeReviewComments>[2]>,
  ) => {
    setError(null);
    const approvals = props.run?.approvals ?? [];
    if (offlineEdit !== null) {
      if (isOfflineEditSaving(composerKey)) return;
      if (parseSideChatCommand(text)) {
        void showAlert(
          "Queued message not updated",
          "A queued message can't move to a side chat. Remove /side or /btw to save it.",
        );
        return;
      }
      if (sending.length > 0 || records.length > 0) {
        void showAlert(
          "Queued message not updated",
          m(msg("Attachments and context can't be added when editing an offline queued message.")),
        );
        return;
      }
      const targetMessageId = offlineEdit.messageId;
      setOfflineEditSaving(composerKey, true);
      let editResult: Awaited<ReturnType<typeof editQueuedExistingMessage>>;
      try {
        editResult = await editQueuedExistingMessage(targetMessageId, { text });
      } finally {
        setOfflineEditSaving(composerKey, false);
      }
      if (editResult === "empty") {
        setError(m(msg("A queued message cannot be left empty.")));
        return;
      }
      if (editResult === "storage_error") {
        setError(m(msg("The message could not be saved to the outbox.")));
        return;
      }
      if (editResult === "saved") {
        if (readOfflineEdit(composerKey)?.messageId === targetMessageId) {
          endOfflineMessageEdit(composerKey);
        }
        editor.current?.blur();
        void flushComposerDrafts();
        return;
      }
      // Conflict (`sending` or `removed`): preserve the edited text in the main thread draft.
      const existingDraft = readComposerDraft(composerKey).text;
      const mergedDraft =
        existingDraft.trim().length === 0 ? typed : `${existingDraft}\n\n${typed}`;
      setComposerDraftText(composerKey, mergedDraft);
      if (readOfflineEdit(composerKey)?.messageId === targetMessageId) {
        endOfflineMessageEdit(composerKey);
      }
      void showAlert(
        editResult === "sending"
          ? m(msg("Message is already sending."))
          : m(msg("Queued message was removed")),
        m(msg("Your edited text was kept in the composer.")),
      );
      return;
    }
    // A redirect's text answers its approval, so a command there is that text.
    const threadCommand =
      props.run !== undefined &&
      props.onSend === undefined &&
      queuedEdit === null &&
      approvals.length === 0;
    if (queuedEdit !== null && parseSideChatCommand(text)) {
      void showAlert(
        "Queued message not updated",
        "A queued message can't move to a side chat. Remove /side or /btw to save it.",
      );
      return;
    }
    if (local.offersUsageLimits && sending.length === 0 && isUsageLimitsCommand(text)) {
      clearDraft();
      setUsageOpenedAt(Date.now());
      return;
    }
    if (
      local.handlesFork &&
      sending.length === 0 &&
      records.length === 0 &&
      isForkComposerCommand(text)
    ) {
      if (!local.forkLatest) {
        setError(m(FORK_UNAVAILABLE));
        return;
      }
      await local.forkLatest(() => {
        if (
          !navigation.isFocused() ||
          shownDraftKey.current !== draftKey ||
          trimMessageText(draftRef.current) !== text ||
          !attachmentsCurrent()
        )
          return false;
        clearDraft();
        return true;
      });
      return;
    }
    const sideChat = threadCommand ? parseSideChatCommand(text) : null;
    if (sideChat) {
      if (local.sideChatUnavailableReason !== null) {
        void showAlert("Side chat not started", local.sideChatUnavailableReason);
        return;
      }
      if (
        sideChat.prompt === "" &&
        sending.length === 0 &&
        records.length === 0 &&
        sendingReviewCommentIds.size === 0
      ) {
        void showAlert("Ask a side question", "Type the question after /side, then send it.");
        return;
      }
    }
    if (
      threadCommand &&
      local.offersFreshSession &&
      sending.length === 0 &&
      records.length === 0 &&
      isClearComposerCommand(text)
    ) {
      setFreshSessionPending(composerKey, true);
      clearDraft();
      return;
    }
    const feedbackCommand =
      threadCommand && local.codexFeedback && sending.length === 0
        ? parseCodexFeedbackCommand(text)
        : null;
    if (feedbackCommand) {
      if (local.activeProviderThreadId === null) {
        void showAlert("Start a Codex thread first", "Send a message before you submit feedback.");
        return;
      }
      void sendCodexFeedback({
        threadRef: props.threadRef,
        key: composerKey,
        command: text,
        reason: feedbackCommand,
        clearDraft,
      });
      return;
    }
    if (queuedEdit !== null) {
      if (!isCurrentQueuedRunEdit(props.threadRef, queuedEdit)) return;
      const failure = await saveQueuedRunEdit(props.threadRef, text, sending, records);
      if (failure !== null) setError(failure);
      return;
    }
    // Cold-start FIFO gate: ensure persisted outbox entries are restored before deciding online vs outbox.
    if (
      props.onSend === undefined &&
      !sideChat &&
      approvals.length === 0 &&
      !isThreadOutboxStarted()
    ) {
      const startedOk = await startThreadOutbox();
      if (!startedOk) {
        setError(m(msg("Could not queue message.")));
        return;
      }
    }
    const threadDetail =
      props.onSend === undefined
        ? appAtomRegistry.get(environmentThreadDetails.threadAtom(props.threadRef))
        : null;
    const offlineModelSelection =
      picks.selection ?? threadDetail?.projection.thread.modelSelection ?? null;
    // Re-read latest composer/thread permission mode at each capture point so permission changes
    // made during attachment uploads are respected; never invent "full-access" when unknown.
    const readResolvedRuntimeMode = () => {
      if (props.onSend !== undefined) return undefined;
      const latestSettings = appAtomRegistry.get(composerSettingsAtom(props.threadRef));
      const latestDetail = appAtomRegistry.get(
        environmentThreadDetails.threadAtom(props.threadRef),
      );
      const latestShell = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom(props.threadRef),
      );
      return (
        latestSettings.runtimeMode ??
        latestDetail?.projection.thread.runtimeMode ??
        latestShell?.runtimeMode
      );
    };
    const isThreadRunning = () => {
      const latestDetail = appAtomRegistry.get(
        environmentThreadDetails.threadAtom(props.threadRef),
      );
      return (
        controls?.busy === true ||
        (latestDetail?.projection.runs.some(
          (run) =>
            run.status === "preparing" ||
            run.status === "queued" ||
            run.status === "starting" ||
            run.status === "running" ||
            run.status === "waiting",
        ) ??
          false)
      );
    };
    const resolveOutboxDispatchMode = (
      compactFirstFlag: boolean,
    ): "queue" | "steer" | "restart" => {
      if (compactFirstFlag) return "queue";
      if (followUp === "steer" || followUp === "restart" || followUp === "queue") {
        return followUp;
      }
      if (!isThreadRunning()) return "queue";
      const resolved = resolveComposerDispatchMode({
        running: true,
        alternateModifier: false,
        activeTurnDefault: followUpBehavior,
        ...(controls ? { canSteer: controls.canSteer } : {}),
      });
      return resolved === "auto" ? "queue" : resolved;
    };
    if (
      props.onSend === undefined &&
      !sideChat &&
      approvals.length === 0 &&
      offlineModelSelection !== null &&
      (!connected || hasQueuedExistingMessages(props.threadRef))
    ) {
      const releaseAttachments = takeDraftAttachments(draftKey, environmentId, sending);
      const reviewComments = takeReviewComments(
        props.threadRef,
        text,
        sendingReviewCommentIds,
        records.length,
      );
      const mergedRecords = [...records, ...(reviewComments.context?.records ?? [])];
      if (reviewComments.text.length === 0 && sending.length === 0) {
        releaseAttachments();
        reviewComments.commit();
        if (readComposerDraft(draftKey).text === typed) clearDraft();
        void flushComposerDrafts();
        return;
      }
      const freshContext = freshSession && local.offersFreshSession;
      const keptFullHistory = compaction.readKeepFullHistory();
      const compactBeforeSend =
        !freshContext &&
        followUp === undefined &&
        compaction.compactsOnSend(reviewComments.text, keptFullHistory);
      const threadInteractionMode = threadDetail?.projection.thread.interactionMode;
      const resolvedDispatchMode = resolveOutboxDispatchMode(compactBeforeSend);
      const enqueueRuntimeMode = readResolvedRuntimeMode();
      const queued = await enqueueExistingThreadMessage({
        environmentId,
        threadId: props.threadRef.threadId,
        messageId: MessageId.make(randomUUID()),
        commandId: CommandId.make(randomUUID()),
        text: reviewComments.text,
        attachments: sending,
        ...(mergedRecords.length > 0 ? { context: { version: 1, records: mergedRecords } } : {}),
        modelSelection: offlineModelSelection,
        ...(enqueueRuntimeMode !== undefined ? { runtimeMode: enqueueRuntimeMode } : {}),
        ...(threadInteractionMode ? { interactionMode: threadInteractionMode } : {}),
        dispatchMode: resolvedDispatchMode,
        ...(compactBeforeSend ? { compactBeforeSend: true } : {}),
        ...(freshContext ? { freshContext: true } : {}),
        createdAt: new Date().toISOString(),
      });
      if (!queued) {
        releaseAttachments();
        restoreDraftAttachments(draftKey, environmentId, sending);
        reviewComments.restore();
        setError(m(msg("Could not queue message.")));
        return;
      }
      releaseAttachments();
      setSentOverSuggestion(composerKey, props.run?.promptSuggestion?.runId ?? null);
      if (freshContext) setFreshSessionPending(composerKey, false);
      reviewComments.commit();
      if (keptFullHistory) setKeepFullHistory(composerKey, false);
      if (readComposerDraft(draftKey).text === typed) clearDraft();
      editor.current?.blur();
      void flushComposerDrafts();
      return;
    }
    let references: ReadonlyArray<ChatAttachment> = [];
    if (sending.length > 0 && props.onSend === undefined) {
      setUploading(true);
      const uploaded = await uploadAttachmentsForSend(environmentId, sending);
      setUploading(false);
      if (uploaded._tag === "Failed") {
        // Upload failed due to transient disconnect on an eligible thread -> capture into outbox.
        if (
          !sideChat &&
          approvals.length === 0 &&
          offlineModelSelection !== null &&
          (uploaded.temporary || !connected)
        ) {
          const releaseAttachments = takeDraftAttachments(draftKey, environmentId, sending);
          const reviewComments = takeReviewComments(
            props.threadRef,
            text,
            sendingReviewCommentIds,
            records.length,
          );
          const mergedRecords = [...records, ...(reviewComments.context?.records ?? [])];
          const freshContext = freshSession && local.offersFreshSession;
          const keptFullHistory = compaction.readKeepFullHistory();
          const compactBeforeSend =
            !freshContext &&
            followUp === undefined &&
            compaction.compactsOnSend(reviewComments.text, keptFullHistory);
          const threadInteractionMode = threadDetail?.projection.thread.interactionMode;
          const uploadFallbackRuntimeMode = readResolvedRuntimeMode();
          const queued = await enqueueExistingThreadMessage({
            environmentId,
            threadId: props.threadRef.threadId,
            messageId: MessageId.make(randomUUID()),
            commandId: CommandId.make(randomUUID()),
            text: reviewComments.text,
            attachments: sending,
            ...(mergedRecords.length > 0
              ? { context: { version: 1, records: mergedRecords } }
              : {}),
            modelSelection: offlineModelSelection,
            ...(uploadFallbackRuntimeMode !== undefined
              ? { runtimeMode: uploadFallbackRuntimeMode }
              : {}),
            ...(threadInteractionMode ? { interactionMode: threadInteractionMode } : {}),
            dispatchMode: resolveOutboxDispatchMode(compactBeforeSend),
            ...(compactBeforeSend ? { compactBeforeSend: true } : {}),
            ...(freshContext ? { freshContext: true } : {}),
            createdAt: new Date().toISOString(),
          });
          if (queued) {
            releaseAttachments();
            setSentOverSuggestion(composerKey, props.run?.promptSuggestion?.runId ?? null);
            if (freshContext) setFreshSessionPending(composerKey, false);
            reviewComments.commit();
            if (keptFullHistory) setKeepFullHistory(composerKey, false);
            if (readComposerDraft(draftKey).text === typed) clearDraft();
            editor.current?.blur();
            void flushComposerDrafts();
            return;
          }
          releaseAttachments();
          restoreDraftAttachments(draftKey, environmentId, sending);
          reviewComments.restore();
        }
        setError(uploaded.message);
        return;
      }
      references = uploaded.references;
    }
    const releaseAttachments = takeDraftAttachments(draftKey, environmentId, sending);
    // Only a message can wait. The outbox keeps a new chat, and a side chat fails at once.
    let messageSent =
      props.onSend || sideChat ? () => {} : keepUnsentMessage(draftKey, text, records);
    const release = () => {
      messageSent();
      releaseAttachments();
    };
    const settle = (failure: string | null, restoreReviewComments?: () => void) => {
      release();
      // A message can wait while its server is removed, which cleared the drafts of its threads.
      const serverRemoved =
        appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId)) === null;
      if (failure === null || serverRemoved) {
        discardAttachmentFiles(sending);
        // A kill before the delayed save would bring the sent message back as a draft.
        void flushComposerDrafts();
        return;
      }
      setError(failure);
      restoreDraft(text, records, sending, restoreReviewComments);
    };
    const refreshReloadedSkills = (sentText: string) => {
      const refresh = skillReloadRefresh({
        prompt: sentText,
        environmentId,
        // A loaded thread can have no shell row, and then no pick; it sends with its stored model.
        instanceId:
          picks.selection?.instanceId ??
          appAtomRegistry.get(environmentThreadDetails.threadAtom(props.threadRef))?.projection
            .thread.modelSelection.instanceId,
        cwd,
      });
      if (!refresh) return;
      void runAtomCommand(appAtomRegistry, serverEnvironment.refreshProviders, refresh, {
        reportFailure: false,
      });
    };
    const context: OrchestrationMessageContext | undefined =
      records.length > 0 ? { version: 1, records } : undefined;
    if (props.onSend) {
      // The text stays until the receiver leaves this screen; the thread's composer reads the
      // stored draft, so only that clears. Held until it answers, so a running upload finishes.
      clearComposerDraft(draftKey);
      setHandingOff(true);
      const failure = await props.onSend(text, sending, context).catch((error: unknown) => {
        // A failed save may follow the chat's queueing, so the text is not restored as a draft.
        setHandingOff(false);
        release();
        setError(error instanceof Error ? error.message : String(error));
        return undefined;
      });
      if (failure === undefined) return;
      if (failure === null) {
        release();
        if (
          sendingReviewCommentIds.size === 0 &&
          appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))?.connection
            .phase === "connected"
        ) {
          refreshReloadedSkills(text);
        }
        return true;
      }
      setHandingOff(false);
      settle(failure);
      return;
    }
    // A composer reopened during the upload, or text shared to this thread, may have saved a newer draft.
    if (readComposerDraft(draftKey).text === typed) clearDraft();
    editor.current?.blur();
    if (sideChat) {
      const reviewComments = takeReviewComments(
        props.threadRef,
        sideChat.prompt,
        sendingReviewCommentIds,
        records.length,
      );
      const sideRecords = [...records, ...(reviewComments.context?.records ?? [])];
      const started = await startSideChat({
        source: props.threadRef,
        prompt: restoreAttachmentOnlyBootstrapPrompt(reviewComments.text, references.length > 0),
        attachments: references,
        draftAttachments: sending,
        context: sideRecords.length > 0 ? { version: 1, records: sideRecords } : undefined,
        modelSelection: picks.selection,
        runtimeMode: picks.runtimeMode,
      });
      if (started._tag === "Failed") {
        settle(started.message ?? "Could not start a side chat.", reviewComments.restore);
        return;
      }
      reviewComments.commit();
      settle(null);
      navigation.push("Thread", {
        ...started.ref,
        title: m(msg("Side chat")),
        subtitle: "",
      });
      return;
    }
    if (approvals.length > 0) {
      const declined = await declineForSend(props.threadRef, approvals, text);
      // Feedback answered the request with the text alone, so the attachments stay for later.
      if (declined === "responded") {
        release();
        restoreDraftAttachments(draftKey, environmentId, sending);
        return;
      }
      if (!declined) {
        release();
        restoreDraft(text, records, sending);
        return;
      }
    }
    // Review comments ride on a send to the thread, after its text, like apps/mobile's draft chips.
    const reviewComments = takeReviewComments(
      props.threadRef,
      text,
      sendingReviewCommentIds,
      records.length,
    );
    const mergedRecords = [...records, ...(reviewComments.context?.records ?? [])];
    // The comments just left their own file, so the saved message carries them from here.
    messageSent();
    messageSent = keepUnsentMessage(draftKey, reviewComments.text, mergedRecords);
    if (reviewComments.context !== undefined) void flushComposerDrafts();
    if (reviewComments.text.length === 0 && references.length === 0) {
      settle(null);
      return;
    }
    // A redirect belongs to the approval it answers; the armed session waits for the next message.
    const freshContext = freshSession && local.offersFreshSession && approvals.length === 0;
    const keptFullHistory = compaction.readKeepFullHistory();
    // A fresh session drops what a compaction would summarize; a picked follow-up mode sends as is.
    const compactFirst =
      !freshContext &&
      approvals.length === 0 &&
      followUp === undefined &&
      compaction.compactsOnSend(reviewComments.text, keptFullHistory);
    const sendCommandId = CommandId.make(randomUUID());
    const sendMessageId = MessageId.make(randomUUID());
    const sendCompactCommandId = compactFirst ? CommandId.make(randomUUID()) : undefined;
    const sendCompactMessageId = compactFirst ? MessageId.make(randomUUID()) : undefined;
    const sendRuntimeMode = readResolvedRuntimeMode();
    setSentOverSuggestion(composerKey, props.run?.promptSuggestion?.runId ?? null);
    const result = await sendMessage({
      ...props.threadRef,
      text: reviewComments.text,
      attachments: references,
      ...(mergedRecords.length > 0 ? { context: { version: 1, records: mergedRecords } } : {}),
      ...(approvals.length > 0 ? { followUp: "steer" as const } : followUp ? { followUp } : {}),
      ...(controls ? { canSteer: controls.canSteer } : {}),
      ...(freshContext ? { freshContext: true } : {}),
      ...(compactFirst ? { compactFirst: true } : {}),
      commandId: sendCommandId,
      messageId: sendMessageId,
      ...(sendCompactCommandId ? { compactCommandId: sendCompactCommandId } : {}),
      ...(sendCompactMessageId ? { compactMessageId: sendCompactMessageId } : {}),
      modelSelection: picks.selection,
      ...(sendRuntimeMode !== undefined ? { runtimeMode: sendRuntimeMode } : {}),
      ...(approvals.length === 0 ? { resendAfterSocketLoss: false } : {}),
      onSent: messageSent,
    });
    // Mid-flight transport loss: capture into the durable outbox reusing the exact pre-allocated
    // commandId and compactCommandId so the message is never lost or duplicated on reconnect.
    if (
      result?._tag === "Failure" &&
      approvals.length === 0 &&
      offlineModelSelection !== null &&
      (Cause.hasInterrupts(result.cause) ||
        shouldRetryThreadOutboxDelivery(Cause.squash(result.cause)))
    ) {
      const threadInteractionMode = threadDetail?.projection.thread.interactionMode;
      const captureDispatchMode = resolveOutboxDispatchMode(compactFirst);
      const captureRuntimeMode = readResolvedRuntimeMode() ?? sendRuntimeMode;
      const captured = await enqueueExistingThreadMessage({
        environmentId,
        threadId: props.threadRef.threadId,
        messageId: sendMessageId,
        commandId: sendCommandId,
        text: reviewComments.text,
        attachments: sending,
        ...(mergedRecords.length > 0 ? { context: { version: 1, records: mergedRecords } } : {}),
        modelSelection: offlineModelSelection,
        ...(captureRuntimeMode !== undefined ? { runtimeMode: captureRuntimeMode } : {}),
        ...(threadInteractionMode ? { interactionMode: threadInteractionMode } : {}),
        dispatchMode: captureDispatchMode,
        dispatchAttempted: true,
        ...(compactFirst
          ? {
              compactBeforeSend: true,
              ...(sendCompactCommandId ? { compactCommandId: sendCompactCommandId } : {}),
              ...(sendCompactMessageId ? { compactMessageId: sendCompactMessageId } : {}),
            }
          : {}),
        ...(freshContext ? { freshContext: true } : {}),
        createdAt: new Date().toISOString(),
      });
      if (captured) {
        release();
        reviewComments.commit();
        if (freshContext) setFreshSessionPending(composerKey, false);
        if (keptFullHistory) setKeepFullHistory(composerKey, false);
        void flushComposerDrafts();
        return;
      }
    }
    const failure =
      result === null
        ? appAtomRegistry.get(environmentThreadDetails.errorAtom(props.threadRef)) === null
          ? "This thread is still loading."
          : m(msg("Could not load conversation"))
        : result._tag === "Failure"
          ? atomCommandFailureMessage(result, m)
          : null;
    if (result?._tag === "Failure" && isBackgroundWorkRefusal(Cause.squash(result.cause))) {
      props.run?.onBackgroundWorkRefusal();
    }
    if (failure !== null) {
      setSentOverSuggestion(composerKey, null);
    } else {
      reviewComments.commit();
      if (freshContext) setFreshSessionPending(composerKey, false);
      // A toggle made while this send was in flight belongs to the next message.
      if (keptFullHistory) setKeepFullHistory(composerKey, false);
      refreshReloadedSkills(reviewComments.text);
      armLiveActivityForThread(
        props.threadRef,
        reviewComments.text.split("\n")[0]?.slice(0, 60) ?? "",
      );
    }
    settle(failure, failure !== null ? reviewComments.restore : undefined);
  };
  const send = async (followUp?: ActiveTurnComposerAction) => {
    if (!canSend || sendInFlightRef.current || !attachmentsCurrent()) return;
    const sending = attachments;
    const typed = draftRef.current;
    const text = trimMessageText(typed);
    const records = composerDraftContext(draftKey, text);
    const sendingReviewCommentIds = new Set(
      appAtomRegistry
        .get(pendingReviewCommentsAtom(props.threadRef))
        .map((comment) => comment.record.contextId),
    );
    if (
      text.length === 0 &&
      sending.length === 0 &&
      keptAttachments.length === 0 &&
      offlineEdit === null &&
      (props.run === undefined || queuedEdit !== null || sendingReviewCommentIds.size === 0)
    ) {
      return;
    }
    sendInFlightRef.current = true;
    setSendInFlight(true);
    let handOffSucceeded = false;
    try {
      handOffSucceeded =
        (await performSend(followUp, sending, typed, text, records, sendingReviewCommentIds)) ===
        true;
    } finally {
      if (!handOffSucceeded) {
        sendInFlightRef.current = false;
        setSendInFlight(false);
      }
    }
  };

  const queuedFollowUp = useRef<{
    readonly draftKey: string;
    readonly followUp: ActiveTurnComposerAction | undefined;
  } | null>(null);
  const sendDictation = (followUp?: ActiveTurnComposerAction) => {
    if (canSendDictation && attachmentsCurrent() && dictation.queueSend()) {
      queuedFollowUp.current = { draftKey, followUp };
    }
  };
  // Cancel only the queued send so the transcript can still reach the editable draft.
  useEffect(() => {
    if (dictation.sendQueued && sendBlocked) {
      queuedFollowUp.current = null;
      globalVoiceSession.cancelPendingSend(composerKey);
    }
  }, [dictation.sendQueued, sendBlocked, composerKey]);
  const sendAfterDictation = useEffectEvent(() => {
    if (!sendOpen || sendInFlightRef.current || !attachmentsCurrent()) return;
    const queued = queuedFollowUp.current;
    if (!dictation.takeQueuedSend()) return;
    queuedFollowUp.current = null;
    if (queued !== null && queued.draftKey !== draftKey) return;
    void send(queued?.followUp);
  });
  // Wait until the render includes both the voice result and any late imports.
  useEffect(() => {
    if (
      dictation.sendReady &&
      sendOpen &&
      !importsPending &&
      attachments === readDraftAttachments(draftKey)
    ) {
      sendAfterDictation();
    }
  }, [dictation.sendReady, sendOpen, importsPending, attachments, draftKey]);

  const resume = async () => {
    if (resuming || props.run === undefined) return;
    setResuming(true);
    await props.run.onResume();
    setResuming(false);
  };

  const placeholder = redirectsApproval
    ? props.run?.approvals[0]?.supportsFeedback
      ? m(msg("Send feedback to decline this request"))
      : m(msg("Send a message to decline and redirect the agent"))
    : (props.placeholder ?? m(msg("Ask anything")));
  const message = error ?? attachmentBlock;
  const compatibility = local.provider?.compatibilityAdvisory;
  const advisory =
    compatibility?.message &&
    (compatibility.status === "unsupported" || compatibility.status === "broken")
      ? { message: compatibility.message, broken: compatibility.status === "broken" }
      : null;
  const offeredPromptSuggestion =
    draft.length === 0 &&
    editable &&
    controls?.busy !== true &&
    queuedEdit === null &&
    !freshSession &&
    props.run?.promptSuggestion?.runId !== sentOverSuggestionRunId
      ? (props.run?.promptSuggestion?.text ?? null)
      : null;
  // apps/mobile's expanded editor: a multi-line draft takes the row and the controls move below.
  const expanded = textSize.expanded && (draft !== "" || offeredPromptSuggestion !== null);
  const suggestionHint = m(msg("Space to use"));
  // A new offer is sized from a native measure before it draws. The editor's own report lands
  // frames later, so the offer would wrap in the one-row composer, then grow and shrink.
  useLayoutEffect(() => {
    const handle = editor.current;
    const row = pillRow.current;
    if (offeredPromptSuggestion === null || handle === null || row === null) return;
    if (textSize.inlineWidth === 0) return;
    const inline = handle.measurePlaceholder(
      offeredPromptSuggestion,
      suggestionHint,
      textSize.inlineWidth,
    );
    const fitsInline = inline.height <= LINE_HEIGHT * 1.5;
    // Expanded, the editor spans the row between its insets.
    const measured = fitsInline
      ? inline
      : handle.measurePlaceholder(
          offeredPromptSuggestion,
          suggestionHint,
          row.getFrame().width - 2 * EXPANDED_TEXT_INSET,
        );
    setTextSize((size) =>
      size.height === measured.height && size.expanded === !fitsInline
        ? size
        : { height: measured.height, expanded: !fitsInline, inlineWidth: size.inlineWidth },
    );
  }, [offeredPromptSuggestion, suggestionHint, textSize.inlineWidth]);
  const showAttachmentStrip =
    keptAttachments.length > 0 ||
    (expanded && attachments.length > 0) ||
    attachments.some((attachment) => voiceMessageDuration(attachment) !== null);
  const editorHeight = Math.min(
    MAX_INPUT_HEIGHT,
    Math.max(BUTTON, textSize.height + 2 * TEXT_INSET),
  );
  const editorScrolls = textSize.height + 2 * TEXT_INSET > MAX_INPUT_HEIGHT;

  // apps/mobile's onPasteText: a paste too long for the draft becomes a text attachment.
  const pasteText = async (text: string, state: ComposerEditorState) => {
    if (!editable) return;
    const range = { start: state.selectionStart, end: state.selectionEnd };
    const insert = () => {
      const insertion = replaceTextSelection({ value: state.text, selection: range, text });
      replaceDraft(insertion.value, insertion.cursor);
    };
    const wouldExceedInputLimit = wouldTextPasteExceedLimit({
      valueLength: state.text.length,
      selection: range,
      textLength: text.length,
      maxLength: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
    });
    if (pastedTextDisposition({ text, canAttach: true, wouldExceedInputLimit }) === "inline") {
      insert();
      return;
    }
    const existingAttachmentNames = keptAttachments.map(({ name }) => name);
    if (
      await addPastedTextAttachment({
        key: draftKey,
        environmentId,
        text,
        existingAttachmentNames,
      })
    )
      return;
    if (!wouldExceedInputLimit) insert();
    else {
      void showAlert(
        "Pasted text is too large for this message",
        "Remove some text or an attachment, then paste again.",
      );
    }
  };

  const insertCitation = (citation: AssistantCitation) => {
    if (!editable) {
      void showAlert(m(msg("Could not add quote")), m(msg("Try again in a moment.")));
      return false;
    }
    const current = draftRef.current;
    const range = selection.current ?? { start: current.length, end: current.length };
    const prefix = leadingBoundary(current, range.start);
    const inserted = `${prefix}${serializeAssistantCitation(citation)} `;
    const next = current.slice(0, range.start) + inserted + current.slice(range.end);
    if (!assistantCitationDraftWithinLimit(next)) {
      void showAlert(
        m(msg("Could not add quote")),
        m(
          msg(
            "This quote would make the message too long to send. Shorten the draft or select less text.",
          ),
        ),
      );
      return false;
    }
    replaceDraft(next, range.start + inserted.length);
    editor.current?.focus();
    return true;
  };
  const latestInsertCitation = useRef(insertCitation);
  useLayoutEffect(() => {
    latestInsertCitation.current = insertCitation;
  });

  // A citation chip opens AssistantCitationSheet; file/thread chips open their target.
  const openChip = (source: string, start: number, end: number) => {
    const [secret] = pastedSecretReferenceFiles(source);
    if (secret !== undefined) {
      void showAlert(secret.name, secretRequestPrivacyNote({ delivery: "file" }, m));
      return;
    }
    const cited = collectAssistantCitations(source)[0];
    if (cited !== undefined) {
      const citation = cited.citation;
      const original = draftRef.current;
      const liveRange = () => {
        if (
          !editable ||
          hasQueuedDictationSend(composerKey) ||
          draftLoaders.get(composerKey)?.selection !== selection
        )
          return null;
        return resolveComposerChipRange(original, draftRef.current, { source, start, end });
      };
      const withComment = (comment: string) => {
        const range = liveRange();
        if (!range) return null;
        const updated = serializeAssistantCitation(withAssistantCitationComment(citation, comment));
        const hasTrailingSpace = range.current[range.end] === " ";
        const next = range.current.slice(0, range.start) + updated + range.current.slice(range.end);
        return assistantCitationDraftWithinLimit(next)
          ? { next, caret: range.start + updated.length + (hasTrailingSpace ? 1 : 0) }
          : null;
      };
      openAssistantCitationSheet({
        citation,
        onRemove: () => {
          const range = liveRange();
          if (!range) return;
          const after = range.current[range.end] === " " ? range.end + 1 : range.end;
          replaceDraft(
            range.current.slice(0, range.start) + range.current.slice(after),
            range.start,
          );
        },
        onCommentChange: (comment) => {
          const change = withComment(comment);
          if (change) replaceDraft(change.next, change.caret);
        },
        canChangeComment: (comment) => withComment(comment) !== null,
        onOpenThread: (target) => goToCitedMessage(navigation, props.threadRef, target),
      });
      return;
    }
    const reference = collectComposerContextReferences(source)[0];
    const found = reference
      ? readComposerDraft(draftKey).records.find((entry) => entry.contextId === reference.contextId)
      : undefined;
    const record = found === undefined || "payload" in found ? undefined : found;
    if (record?.kind === "thread") {
      navigation.push("Thread", {
        environmentId: record.environmentId,
        threadId: record.threadId,
        title: record.title,
        subtitle: "",
      });
      return;
    }
    const token = reference ? undefined : collectComposerInlineTokens(`${source} `)[0];
    const path =
      record?.kind === "mention" ? record.path : token?.type === "mention" ? token.value : null;
    if (path !== null && props.run !== undefined) {
      navigation.push("ThreadFile", { ...props.threadRef, path });
    }
  };

  const attachButton = (
    <AttachButton
      size={BUTTON}
      enabled={editable}
      supportsFiles={supportsFiles}
      {...(canAddSecret ? { onAddSecret: addSecret } : {})}
      onPick={(source) =>
        void pickDraftAttachments({
          key: draftKey,
          environmentId,
          source,
          readExistingCount: () => readQueuedEditAttachmentCount(props.threadRef, draftKey),
        })
      }
    />
  );
  const compactControl =
    compaction.tokens === null ? null : (
      <CompactBeforeSendControl
        composerKey={composerKey}
        tokens={compaction.tokens}
        keepFullHistory={compaction.keepFullHistory}
        enabled={canOperate}
      />
    );
  const trailingControls = (
    <>
      {compactControl}
      {/* The expanded row spells out the model, as apps/mobile's expanded toolbar does. */}
      <ModelChip threadRef={props.threadRef} compact={!expanded} summary={summary} />
      {expanded ? <View layout={{ flex: 1 }} /> : null}
      {dictation.isAvailable || dictating ? (
        <RoundButton
          icon={phase === "recording" ? "stop.fill" : "mic"}
          title={
            dictationBusy
              ? m(msg("Preparing voice input"))
              : phase === "recording"
                ? m(msg("Stop voice input"))
                : m(msg("Start dictation"))
          }
          onPress={phase === "recording" ? dictation.stop : () => void startVoiceInput()}
          filled={false}
          {...(phase === "recording" ? { tone: "secondary" as const } : {})}
          large={usesLargeControls}
          enabled={!dictation.sendQueued && (recording || editable)}
          busy={dictationBusy}
        />
      ) : null}
      {dictating ? (
        <SendButton
          presentation={presentation}
          large={usesLargeControls}
          enabled={canSendDictation}
          busy={dictation.sendQueued}
          onSend={sendDictation}
        />
      ) : showStop ? (
        <RoundButton
          icon="stop.fill"
          title={m(msg("Stop agent"))}
          onPress={onStop}
          enabled={canOperate}
          filled
          large={usesLargeControls}
          tone="danger"
          menu={canOperate ? <StopOverlay onStop={onStop} /> : null}
        />
      ) : showResume ? (
        <RoundButton
          icon="play"
          title={m(msg("Resume thread"))}
          onPress={() => void resume()}
          filled
          large={usesLargeControls}
          enabled={!resuming}
        />
      ) : (
        <SendButton
          presentation={presentation}
          large={usesLargeControls}
          enabled={canSend}
          busy={dictation.sendQueued || sendInFlight}
          onSend={(followUp) => void send(followUp)}
        />
      )}
    </>
  );
  const outerLayout = useMemo(
    () => ({
      position: "absolute" as const,
      left: sides.left + 12,
      right: sides.right + 12,
      bottom: composerBottom,
      gap: 6,
    }),
    [sides.left, sides.right, composerBottom],
  );
  const pillContainerLayout = useMemo(
    () => ({
      minHeight,
      paddingLeft: rowPadding,
      paddingRight: rowPadding,
      paddingTop: rowPaddingVertical,
      paddingBottom: rowPaddingVertical,
    }),
    [minHeight, rowPadding, rowPaddingVertical],
  );
  const hasCompactAttachments = attachments.length > 0 || compactControl !== null;
  const textLayout = useMemo(
    () => ({
      flex: 1,
      // apps/mobile's INLINE_EDITOR_MIN_WIDTH: the draft keeps its share of the
      // one-row composer unless attachments or the compaction control need it.
      minWidth: expanded || hasCompactAttachments ? 0 : ("40%" as const),
      height: editorHeight,
      // apps/mobile's inline editor starts 4 pt after the attach button.
      marginLeft: expanded ? EXPANDED_TEXT_INSET - rowPadding : 2,
      marginRight: expanded ? EXPANDED_TEXT_INSET - rowPadding : 0,
    }),
    [expanded, hasCompactAttachments, editorHeight, rowPadding],
  );
  return (
    <View
      ref={(view) => {
        if (view === null) return;
        draftLoaders.set(composerKey, { draftKey, replace: showDraft, selection, editor });
        citationInserters.set(composerKey, (citation) => latestInsertCitation.current(citation));
        return () => {
          draftLoaders.delete(composerKey);
          citationInserters.delete(composerKey);
        };
      }}
      layout={outerLayout}
    >
      <ComposerCommandMenu
        threadRef={props.threadRef}
        draftKey={draftKey}
        trigger={editable ? trigger : null}
        atPromptStart={trigger !== null && isTriggerAtPromptStart(draft, trigger)}
        expandsSkillText={trigger?.kind === "skill" && draft[trigger.rangeStart] === ":"}
        hasThread={props.run !== undefined}
        picks={picks}
        local={local}
        project={project}
        cwd={cwd}
        onEdit={menuEdit}
        onSettle={menuSettle}
        onExpandSkill={menuExpandSkill}
        onAddSecret={canAddSecret ? addSecret : null}
      />
      {recording || transcribing ? <DictationLevelPill levels={dictation.levels} /> : null}
      {props.accessory}
      {props.run?.userInput ? (
        <PendingUserInputCard
          key={props.run.userInput.requestId}
          threadRef={props.threadRef}
          request={props.run.userInput}
          canOperate={canOperate}
          onStop={onStop}
          composerShowsStop={showStop}
        />
      ) : null}
      {queuedEdit === null && offlineEdit === null ? null : (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 16,
            paddingRight: 8,
          }}
        >
          <Icon name="pencil" size={12} color={theme.muted} />
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ flex: 1 }}
          >
            {m(msg("Editing queued message"))}
          </Text>
          <Pressable
            onPress={() => {
              if (savingAnyEdit) return;
              dictation.cancel();
              if (offlineEdit !== null) endOfflineMessageEdit(composerKey);
              else endQueuedRunEdit(props.threadRef);
            }}
            layout={{ height: 36, justifyContent: "center", paddingLeft: 8, paddingRight: 8 }}
          >
            <Text
              fontSize={15}
              fontWeight="medium"
              color={savingAnyEdit ? theme.muted : theme.primaryText}
            >
              {m(msg("Cancel"))}
            </Text>
          </Pressable>
        </View>
      )}
      {advisory ? (
        <Text
          fontSize={12}
          color={advisory.broken ? theme.danger : theme.foreground}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {advisory.message}
        </Text>
      ) : null}
      {modelUnavailable ? (
        <Pressable
          onPress={() => openModelPicker(props.threadRef)}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }}
        >
          <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
            {m(msg("Model unavailable. Open model settings."))}
          </Text>
        </Pressable>
      ) : null}
      {freshSession &&
      local.offersFreshSession &&
      queuedEdit === null &&
      offlineEdit === null &&
      !redirectsApproval ? (
        <ComposerNotice
          icon="arrow.clockwise"
          text={m(
            msg(
              "Your next message starts a fresh session. The agent won't see earlier messages in this thread.",
            ),
          )}
          onDismiss={() => setFreshSessionPending(composerKey, false)}
        />
      ) : null}
      {usageOpenedAt === null ? null : (
        <ComposerUsageLimits
          threadRef={props.threadRef}
          openedAt={usageOpenedAt}
          maxHeight={280}
          onClose={() => setUsageOpenedAt(null)}
        />
      )}
      <ComposerFeedback composerKey={composerKey} />
      {dictation.state.error !== null ? (
        dictation.state.errorCode === "no-speech" ? (
          <ComposerNotice icon="mic" text={dictation.state.error} />
        ) : (
          <ComposerNotice
            icon="exclamationmark.circle"
            text={dictation.state.error}
            tone="danger"
            onDismiss={dictation.cancel}
          />
        )
      ) : message === null ? null : (
        <Text
          fontSize={13}
          color={theme.danger}
          numberOfLines={3}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {message}
        </Text>
      )}
      <ComposerSurface radius={pillRadius}>
        {showAttachmentStrip ? (
          <View layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 2 }}>
            <AttachmentStrip
              environmentId={environmentId}
              attachments={attachments}
              queued={keptAttachments}
              enabled={editable}
              onRemove={(id) => removeDraftAttachment(draftKey, environmentId, id)}
              onRemoveQueued={(id) => {
                removeQueuedRunEditAttachment(props.threadRef, id);
                // The native editor holds its own text, so it takes the draft without that chip.
                const text = readComposerDraft(draftKey).text;
                if (text !== draftRef.current) replaceDraft(text);
              }}
              onPreview={(id) => {
                if (editable) void previewDraftAttachments(attachments, id);
              }}
              onPreviewQueued={(attachment) => {
                if (editable) openAttachment(navigation, props.threadRef, attachment);
              }}
            />
          </View>
        ) : null}
        <View ref={pillRow} layout={pillContainerLayout}>
          <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 2 }}>
            {expanded ? null : attachButton}
            <View layout={textLayout}>
              <ComposerEditor
                placeholder={offeredPromptSuggestion ?? placeholder}
                placeholderHint={offeredPromptSuggestion === null ? undefined : suggestionHint}
                textColor={theme.foreground}
                placeholderColor={theme.secondary}
                fontSize={FONT_SIZE}
                font={uiFonts.regular}
                lineHeight={LINE_HEIGHT}
                contentInsetVertical={TEXT_INSET}
                editable={editable}
                scrollEnabled={editorScrolls}
                enterBehavior={composerEnterBehavior}
                submitTitle={presentation.label}
                alternateSubmitTitle={
                  presentation.alternate === null
                    ? presentation.label
                    : m(FOLLOW_UP_ACTION_LABEL[presentation.alternate])
                }
                textPasteThresholdBytes={PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES}
                maxInputChars={PROVIDER_SEND_TURN_MAX_INPUT_CHARS}
                {...(props.onFocusChange === undefined
                  ? {}
                  : { onFocusChange: props.onFocusChange })}
                onAttach={(handle) => {
                  editor.current = handle;
                  const text = draftRef.current;
                  handle.setDocument(
                    {
                      text,
                      selectionStart: selection.current?.start ?? text.length,
                      selectionEnd: selection.current?.end ?? text.length,
                    },
                    chipsFor(text),
                  );
                  return () => {
                    if (editor.current === handle) editor.current = null;
                    props.onFocusChange?.(false);
                  };
                }}
                onChange={(state) => {
                  // Mobile has no Tab key; a leading space has no other use in an empty draft.
                  if (
                    offeredPromptSuggestion !== null &&
                    (state.text === " " || state.text === "\u3000")
                  ) {
                    const end = offeredPromptSuggestion.length;
                    replaceDraft(offeredPromptSuggestion);
                    // UIKit places its caret after the typed space once this edit returns.
                    requestAnimationFrame(() => editor.current?.setSelection(end, end));
                    return;
                  }
                  const previous = draftRef.current;
                  draftRef.current = state.text;
                  setDraft(state.text);
                  setComposerDraftText(draftKey, state.text);
                  props.onEdit?.();
                  track(state.text, { start: state.selectionStart, end: state.selectionEnd });
                  editor.current?.setChips(state.text, chipsFor(state.text));
                  offerToSecurePastedKeys(previous, state.text);
                }}
                onSelectionChange={(state) =>
                  track(state.text, { start: state.selectionStart, end: state.selectionEnd })
                }
                onSubmit={(alternate) =>
                  void (dictating ? sendDictation : send)(
                    alternate && presentation.alternate !== null
                      ? presentation.alternate
                      : undefined,
                  )
                }
                onPasteImages={(fileURLs, loading, providerFailed) => {
                  if (
                    (editable || dictation.sendQueued) &&
                    (fileURLs.length > 0 || providerFailed)
                  ) {
                    void addPastedImages({
                      key: draftKey,
                      environmentId,
                      existingCount: keptAttachments.length,
                      fileURLs,
                      providerFailed,
                      onFailure: () => globalVoiceSession.cancelPendingSend(composerKey),
                    });
                  }
                  loadingPasteRef.current = loading;
                  setLoadingPaste(loading);
                }}
                onPasteText={(text, state) => void pasteText(text, state)}
                onChipPress={openChip}
                onContentSizeChange={(width, height, viewWidth) => {
                  setTextSize((size) =>
                    nextComposerTextSize(
                      size,
                      { width, height, viewWidth },
                      draftRef.current || (offeredPromptSuggestion ?? ""),
                      {
                        lineHeight: LINE_HEIGHT,
                        minMeasurableWidth: MIN_MEASURABLE_WIDTH,
                      },
                    ),
                  );
                }}
                layout={EDITOR_FILL_LAYOUT}
              />
            </View>
            {expanded ? null : (
              <>
                {attachments.length > 0 && !showAttachmentStrip ? (
                  <CompactAttachments
                    attachments={attachments}
                    environmentId={environmentId}
                    limit={splitExpanded ? 3 : 1}
                    {...(editable
                      ? {
                          onRemove: (id) => removeDraftAttachment(draftKey, environmentId, id),
                        }
                      : {})}
                    onPreview={(id) => {
                      if (editable) void previewDraftAttachments(attachments, id);
                    }}
                  />
                ) : null}
                {trailingControls}
              </>
            )}
          </View>
          {expanded ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              {attachButton}
              {trailingControls}
            </View>
          ) : null}
        </View>
      </ComposerSurface>
      {operateDenied ? (
        <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 16, paddingRight: 16 }}>
          {m(msg("This connection cannot control this task. You can still edit your draft."))}
        </Text>
      ) : null}
    </View>
  );
});
