import { useAtomValue } from "@effect/atom-react";
import { formatComposerModelMention } from "@t3tools/client-runtime/composer-model-mentions";
import {
  isProviderSkillUserInvocable,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import {
  type ActiveTurnComposerAction,
  composerRunsDraftLocally,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { parseCodexFeedbackCommand } from "@t3tools/client-runtime/state/threads";
import {
  pastedTextDisposition,
  replaceTextSelection,
  wouldTextPasteExceedLimit,
  PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES,
} from "@t3tools/client-runtime/text-paste";
import {
  type AssistantCitation,
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ScopedThreadRef,
} from "@t3tools/contracts";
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
  type ComposerInlineToken,
} from "@t3tools/shared/composerInlineTokens";
import {
  type ComposerTrigger,
  detectComposerTrigger,
  isClearComposerCommand,
  parseSideChatCommand,
  replaceTextRange,
} from "@t3tools/shared/composerTrigger";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { trimMessageText } from "@t3tools/shared/model";
import { msg } from "gt-i18n";
import * as Cause from "effect/Cause";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { t3Platform } from "../../platform/native.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";

import { useIsSplitExpanded } from "../../navigation/splitView.ts";
import { useIOSChromePosture, usesLargeIOSComposerControls } from "../../ui/chromePosture.ts";

import { openModelPicker, useModelSummary, useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { isModelSelectionUnavailable } from "../modelPicker/modelOptions.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { armLiveActivityForLocalWork } from "../notifications/pushRegistration.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  addPastedImages,
  addPastedTextAttachment,
  attachmentSendBlockReason,
  clearDraftAttachments,
  type DraftAttachment,
  discardAttachmentFiles,
  pickDraftAttachments,
  previewDraftAttachments,
  removeDraftAttachment,
  restoreDraftAttachments,
  takeDraftAttachments,
  uploadAttachmentsForSend,
  useAttachmentUploadStatuses,
  useDraftAttachments,
} from "../../state/composerAttachments.ts";
import {
  clearComposerDraft,
  composerDraftContext,
  freshSessionAtom,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
  setFreshSessionPending,
  setKeepFullHistory,
  useComposerDraftsReady,
} from "../../state/composerDrafts.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { declineForSend } from "../../state/threadRequests.ts";
import {
  endQueuedRunEdit,
  removeQueuedRunEditAttachment,
  saveQueuedRunEdit,
  type ThreadRunControls,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
} from "../../state/threadRun.ts";
import { pendingReviewCommentsAtom, takeReviewComments } from "../../state/reviewComments.ts";
import { environmentProjects, environmentThreadShells, sendMessage } from "../../state/threads.ts";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerEditorState,
} from "../../ui/ComposerEditor.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SurfaceFrame } from "../../ui/SurfaceFrame.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { openAttachment } from "../files/openAttachment.ts";
import { AttachButton, AttachmentStrip, CompactAttachments } from "./AttachmentStrip.tsx";
import {
  assistantCitationDraftWithinLimit,
  openAssistantCitationSheet,
} from "./AssistantCitationSheet.tsx";
import { CompactBeforeSendControl, useCompactBeforeSend } from "./CompactBeforeSend.tsx";
import { composerChips } from "./composerChips.ts";
import { nextComposerTextSize } from "./composerTextSize.logic.ts";
import {
  ComposerCommandMenu,
  type ComposerMenuEdit,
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
import {
  formatVoiceElapsed,
  resolveVoiceComposerPresentation,
} from "../voice/voiceInputPresentation.ts";
import {
  type ComposerSendPresentation,
  FOLLOW_UP_ACTION_LABEL,
  FOLLOW_UP_ACTION_SUBTITLE,
} from "./sendPresentation.ts";
import { resolveComposerSendPresentation } from "./sendPresentation.ts";
import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useThreadContentInsets } from "./embedWidth.ts";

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

type Selection = { readonly start: number; readonly end: number };

function triggerAt(text: string, selection: Selection | null): ComposerTrigger | null {
  if (selection === null || selection.start !== selection.end) return null;
  const trigger = detectComposerTrigger(text, selection.end);
  return trigger !== null && !isInsideMarkdownCode(text, selection.end) ? trigger : null;
}

function sameTrigger(a: ComposerTrigger | null, b: ComposerTrigger | null): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.kind === b.kind &&
      a.query === b.query &&
      a.rangeStart === b.rangeStart &&
      a.rangeEnd === b.rangeEnd)
  );
}

function ComposerSendPill(props: { readonly large?: boolean; readonly children: React.ReactNode }) {
  const theme = useTheme();
  const pillHeight = props.large ? 42 : 34;
  return (
    <View
      layout={{
        height: BUTTON,
        justifyContent: "center",
        paddingRight: props.large ? 4 : 6,
      }}
    >
      <SurfaceFrame
        tokens={theme.surfaceTokens.pill.surface}
        cornerRadius={pillHeight / 2}
        contentLayout={{
          flexDirection: "row",
          alignItems: "center",
          height: pillHeight,
        }}
      >
        {props.children}
      </SurfaceFrame>
    </View>
  );
}

function ComposerSendPillSlot(props: {
  readonly kind: "mic" | "action" | "stop";
  readonly icon?: string;
  readonly onPress: () => void;
  readonly large?: boolean;
  readonly enabled?: boolean;
  /** A native menu over the slot, opened by a long press. */
  readonly menu?: React.ReactNode;
}) {
  const theme = useTheme();
  const pill = theme.surfaceTokens.pill;
  const enabled = props.enabled ?? true;
  const pillHeight = props.large ? 42 : 34;
  const slotWidth = props.large ? 40 : 34;
  const stopSquareSize = props.large ? 13 : 11;
  const iconSize = props.kind === "mic" ? (props.large ? 19 : 16) : props.large ? 19 : 15;
  return (
    <Pressable
      onPress={() => {
        if (enabled) props.onPress();
      }}
      layout={{
        width: slotWidth,
        height: pillHeight,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      {props.kind === "stop" ? (
        <View
          layout={{ width: stopSquareSize, height: stopSquareSize }}
          style={{
            background: pill.stopColor,
            cornerRadius: 2.5,
            opacity: enabled ? 1 : 0.45,
          }}
        />
      ) : props.icon ? (
        <Icon
          name={props.icon}
          size={iconSize}
          color={props.kind === "mic" ? pill.iconColor : pill.foregroundColor}
          opacity={enabled ? 1 : 0.58}
        />
      ) : null}
      {props.menu}
    </Pressable>
  );
}

function RoundButton(props: {
  readonly icon: string;
  readonly onPress: () => void;
  readonly filled: boolean;
  readonly large?: boolean;
  readonly enabled?: boolean;
  readonly tone?: "danger";
  /** A native menu over the button, opened by a long press. */
  readonly menu?: React.ReactNode;
}) {
  const theme = useTheme();
  const enabled = props.enabled ?? true;
  const danger = props.tone === "danger";
  const sendSize = props.large ? 42 : 30;
  const sendIconSize = props.large ? 19 : 15;
  const iconSize = props.large ? 20 : 18;
  const accentFill =
    props.filled && enabled && !danger ? theme.surfaceTokens.primaryFill : undefined;
  return (
    <Pressable
      onPress={() => {
        if (enabled) props.onPress();
      }}
      layout={{
        width: props.filled && props.large ? 52 : BUTTON,
        height: BUTTON,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      {props.filled ? (
        <View
          layout={{
            width: sendSize,
            height: sendSize,
            justifyContent: "center",
            alignItems: "center",
          }}
          style={{
            background: !enabled
              ? theme.composerSendDisabled
              : danger
                ? theme.dangerBackground
                : (accentFill ?? theme.primary),
            cornerRadius: sendSize / 2,
          }}
        >
          <Icon
            name={props.icon}
            size={sendIconSize}
            color={
              !enabled
                ? theme.tertiary
                : danger
                  ? theme.danger
                  : accentFill
                    ? "#ffffff"
                    : theme.primaryForeground
            }
          />
        </View>
      ) : (
        <Icon
          name={props.icon}
          size={iconSize}
          color={enabled ? theme.iconMuted : theme.tertiary}
        />
      )}
      {props.menu}
    </Pressable>
  );
}

/** Send slot inside ComposerSendPill, with apps/mobile's long-press menu of follow-up modes. */
function SendButton(props: {
  readonly presentation: ComposerSendPresentation;
  readonly large?: boolean;
  readonly enabled: boolean;
  readonly onSend: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const m = useMessages();
  const { presentation } = props;
  const actions = [presentation.action, presentation.alternate].filter(
    (action): action is ActiveTurnComposerAction => action !== null,
  );
  return (
    <ComposerSendPillSlot
      kind="action"
      icon={presentation.icon}
      onPress={() => props.onSend()}
      large={props.large}
      enabled={props.enabled}
      menu={
        props.enabled && presentation.alternate !== null ? (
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

function Waveform(props: { readonly levels: ReadonlyArray<number> }) {
  const theme = useTheme();
  const recent = props.levels.slice(-7).reverse();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 3, height: 24 }}>
      {Array.from({ length: 13 }, (_, index) => {
        const distance = Math.abs(index - 6);
        const value = (recent[distance] ?? 0) * (1 - distance * 0.1);
        return (
          <View
            key={index}
            layout={{ width: 3, height: 3 + value * 21 }}
            style={{ background: theme.secondary, cornerRadius: 1.5 }}
          />
        );
      })}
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
  const color = props.tone === "danger" ? theme.danger : theme.secondary;
  return (
    <SurfaceFrame
      tokens={theme.surfaceTokens.card}
      cornerRadius={16}
      contentLayout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 12,
        paddingRight: props.onDismiss ? 4 : 12,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      <Icon name={props.icon} size={13} color={color} />
      <View layout={{ flex: 1, gap: 2, paddingTop: 2, paddingBottom: 2 }}>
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
          layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      ) : null}
    </SurfaceFrame>
  );
}

/** The model the next message runs on; opens the picker. Spelled out only on a multi-line draft. */
function ModelChip(props: { readonly threadRef: ScopedThreadRef; readonly compact: boolean }) {
  const theme = useTheme();
  const summary = useModelSummary(props.threadRef);
  return (
    <Pressable
      onPress={() => openModelPicker(props.threadRef)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: props.compact ? "center" : "flex-start",
        gap: 5,
        height: BUTTON,
        paddingLeft: props.compact ? 0 : 6,
        paddingRight: props.compact ? 0 : 6,
        // Only the spelled-out label truncates; shrinking the icon-only chip would clip it.
        flexShrink: props.compact ? 0 : 1,
        minWidth: props.compact ? BUTTON : 0,
      }}
    >
      {summary.driver === null ? null : <ProviderIcon driver={summary.driver} size={16} />}
      {props.compact ? null : (
        <Text
          fontSize={13}
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          ellipsizeMode="tail"
          layout={{ flexShrink: 1 }}
        >
          {summary.effortLabel ? `${summary.label} · ${summary.effortLabel}` : summary.label}
        </Text>
      )}
    </Pressable>
  );
}

// Each mounted thread composer, so the queue sheet's Edit and quote actions can update its draft.
const draftLoaders = new Map<string, (text: string) => void>();
const citationInserters = new Map<string, (citation: AssistantCitation) => void>();

const draftKeyOf = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** Puts `text` in the thread's composer, if it is on screen. */
export function loadComposerDraft(ref: ScopedThreadRef, text: string): void {
  draftLoaders.get(draftKeyOf(ref))?.(text);
}

/** Puts `text` in the thread's composer now if it is on screen, else its saved draft. */
export function queueComposerDraft(ref: ScopedThreadRef, text: string): void {
  const loader = draftLoaders.get(draftKeyOf(ref));
  if (loader) loader(text);
  else setComposerDraftText(draftKeyOf(ref), text);
}

/** Inserts an assistant citation chip into the thread's composer and focuses it. */
export function insertComposerCitation(ref: ScopedThreadRef, citation: AssistantCitation): void {
  const inserter = citationInserters.get(draftKeyOf(ref));
  if (inserter) {
    inserter(citation);
    return;
  }
  const key = draftKeyOf(ref);
  const current = readComposerDraft(key).text;
  const prefix = current.length > 0 && !/\s$/.test(current) ? " " : "";
  const next = `${current}${prefix}${serializeAssistantCitation(citation)} `;
  if (assistantCitationDraftWithinLimit(next)) setComposerDraftText(key, next);
}

/** The thread's glass composer: a growing multi-line draft, dictation and send. */
export function Composer(props: {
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
  /** An existing thread's run: Stop, Resume, the send-mode menu and approvals a send declines. */
  readonly run?: {
    readonly controls: ThreadRunControls;
    /** Approvals a send declines first (none while a question is open). */
    readonly approvals: ReadonlyArray<ThreadPendingApproval>;
    readonly onStop: () => void;
    readonly onResume: () => Promise<void>;
    /** The provider's predicted next prompt; a space typed into the empty composer inserts it. */
    readonly promptSuggestion: string | null;
  };
}) {
  const theme = useTheme();
  const { uiFonts } = useAppearanceTypography();
  const m = useMessages();
  const sides = useThreadContentInsets();
  const splitExpanded = useIsSplitExpanded();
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
      : props.bottomInset + 8;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const editor = useRef<ComposerEditorHandle | null>(null);
  const composerKey = draftKeyOf(props.threadRef);
  const [draft, setDraft] = useState(() => readComposerDraft(composerKey).text);
  const draftRef = useRef(draft);
  const selection = useRef<Selection | null>(null);
  // Changes only when the `/`, `$` or `@` word under the caret does, not on every keystroke.
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [usageOpenedAt, setUsageOpenedAt] = useState<number | null>(null);
  const [resuming, setResuming] = useState(false);
  const [uploading, setUploading] = useState(false);
  const { followUpBehavior, composerEnterBehavior } = useAtomValue(preferencesAtom);
  // The draft's fitted text height, whether it has its own row above the controls (apps/mobile's
  // expanded editor), and the width it had inline, so a draft that fits there collapses again.
  const [textSize, setTextSize] = useState({
    height: LINE_HEIGHT,
    expanded: false,
    inlineWidth: 0,
  });
  const queuedEdit = useQueuedRunEdit(props.run ? props.threadRef : null);
  const savingEdit = useQueuedRunEditSaving(props.threadRef);
  const local = useComposerLocalCommands(props.threadRef, props.run !== undefined);
  const picks = useThreadPicks(props.threadRef);
  const { cwd } = useComposerWorkspace(props.threadRef, props.run !== undefined);
  // What the draft's `$skill` and `model:` mentions chip as.
  const skillLabels = new Map(
    (local.provider ? resolveProviderSkillsForCwd(local.provider, cwd) : [])
      .filter(isProviderSkillUserInvocable)
      .map((skill) => [skill.name, skill.displayName?.trim() || skill.name] as const),
  );
  const modelLabels = new Map(
    picks.options.map(
      (option) =>
        [
          formatComposerModelMention(option.selection.instanceId, option.selection.model),
          option.label,
        ] as const,
    ),
  );
  const locale = useFormattingLocale();
  const inlineTokens = useRef<ReadonlyArray<ComposerInlineToken>>([]);
  const chipsFor = (text: string) => {
    const result = composerChips({
      text,
      records: readComposerDraft(composerKey).records,
      skillLabels,
      modelLabels,
      theme,
      previous: inlineTokens.current,
      resolve: m,
      locale,
    });
    inlineTokens.current = result.inlineTokens;
    return result.chips;
  };
  const chipInputsKey = `${[...skillLabels].join()}\u0000${[...modelLabels].join()}`;
  const latestChipsFor = useRef(chipsFor);
  useLayoutEffect(() => {
    latestChipsFor.current = chipsFor;
  });
  // The native editor holds chips drawn from labels and colors that can load after its text.
  useEffect(() => {
    const text = draftRef.current;
    editor.current?.setChips(text, latestChipsFor.current(text));
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- re-chips only when those change
  }, [chipInputsKey, theme, m, locale]);

  const track = (text: string, range: Selection | null) => {
    selection.current = range;
    const next = triggerAt(text, range);
    setTrigger((current) => (sameTrigger(current, next) ? current : next));
  };

  const replaceDraft = (text: string, caret = text.length) => {
    draftRef.current = text;
    track(text, { start: caret, end: caret });
    setDraft(text);
    setComposerDraftText(composerKey, text);
    if (text === "") setTextSize((size) => ({ ...size, expanded: false }));
    editor.current?.setDocument(
      { text, selectionStart: caret, selectionEnd: caret },
      chipsFor(text),
    );
  };
  // The text and the mention records it named both leave with a send.
  const clearDraft = () => {
    replaceDraft("");
    clearComposerDraft(composerKey);
  };
  // Restore records before replacing the draft so chip sync resolves them instead of marking them unavailable.
  const restoreDraft = (text: string, records: ReadonlyArray<ComposerContextRecord>) => {
    restoreComposerDraft(composerKey, text, records);
    replaceDraft(text);
  };

  const latestMenuEdit = useRef<ComposerMenuEdit>(() => {});
  useLayoutEffect(() => {
    latestMenuEdit.current = (menuTrigger, replacement) => {
      const result = replaceTextRange(
        draftRef.current,
        menuTrigger.rangeStart,
        menuTrigger.rangeEnd,
        replacement,
      );
      replaceDraft(result.text, result.cursor);
    };
  });
  const [menuEdit] = useState(() => {
    const edit: ComposerMenuEdit = (menuTrigger, replacement) =>
      latestMenuEdit.current(menuTrigger, replacement);
    return edit;
  });

  const latestReplaceDraft = useRef(replaceDraft);
  useLayoutEffect(() => {
    latestReplaceDraft.current = replaceDraft;
  });

  // A composer that opened before the saved drafts were read takes its own once they are.
  const draftsReady = useComposerDraftsReady();
  useEffect(() => {
    if (!draftsReady || draftRef.current !== "") return;
    const saved = readComposerDraft(composerKey).text;
    if (saved !== "") latestReplaceDraft.current(saved);
  }, [draftsReady, composerKey]);
  const environmentId = props.threadRef.environmentId;
  const freshSession = useAtomValue(freshSessionAtom(composerKey));
  const connected = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (presentation) => presentation?.connection.phase === "connected",
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const operateDenied = connected && !canOperate;
  const modelUnavailable =
    connected && isModelSelectionUnavailable(picks.config, picks.selection, picks.projectId);
  const attachments = useDraftAttachments(composerKey);
  const uploadStatuses = useAttachmentUploadStatuses();
  const hasServerConfig = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config !== null,
  );

  const dictation = useDictation({
    ownerKey: composerKey,
    environmentId,
    label: props.run !== undefined ? m(msg("Thread")) : m(msg("New thread")),
    read: () => {
      const text = readComposerDraft(composerKey).text;
      return {
        ownerKey: composerKey,
        text,
        selection: selection.current ?? { start: text.length, end: text.length },
      };
    },
    commit: (text, nextSelection) => {
      const loader = draftLoaders.get(composerKey);
      if (loader) {
        replaceDraft(text, nextSelection.end);
      } else {
        setComposerDraftText(composerKey, text);
      }
    },
  });
  const phase = dictation.state.phase;
  const capturing = phase === "preparing" || phase === "recording";
  const transcribing = phase === "transcribing" || phase === "post-processing";
  const dictating = capturing || transcribing;
  const microphoneSettings =
    phase === "error" &&
    (dictation.state.errorAction === "settings" ||
      dictation.state.errorCode === "microphone-blocked");
  const openMicrophoneSettings = () => {
    dictation.cancel();
    t3Platform().openAppSettings();
  };
  const keptAttachments = queuedEdit?.existingAttachments ?? [];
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
    (queuedEdit === null && reviewCommentCount > 0);
  const workspaceBlocked = props.workspaceMissing === true && queuedEdit === null;
  const canSend =
    hasContent &&
    !workspaceBlocked &&
    attachmentBlock === null &&
    !operateDenied &&
    !modelUnavailable &&
    !capturing &&
    !transcribing &&
    !savingEdit &&
    !uploading;
  const controls = props.run?.controls;
  const redirectsApproval = (props.run?.approvals.length ?? 0) > 0;
  // `/side`, `/clear`, `/usage` and Codex's `/feedback` run here, so they never queue or steer.
  const draftRunsLocally = composerRunsDraftLocally({
    text: draft,
    holdsOnlyText: attachments.length === 0,
    sideChat: props.run !== undefined && props.onSend === undefined && !redirectsApproval,
    usageLimits: local.offersUsageLimits,
    codexFeedback: local.codexFeedback && !redirectsApproval,
    freshSession: local.offersFreshSession && !redirectsApproval,
  });
  const presentation = resolveComposerSendPresentation(
    {
      editingQueuedMessage: queuedEdit !== null,
      running: controls?.busy === true && !draftRunsLocally,
      canSteer: controls?.canSteer === true,
      followUpBehavior: redirectsApproval ? "steer" : followUpBehavior,
      deliveryDeferred: !draftRunsLocally && (!connected || (controls?.queuedCount ?? 0) > 0),
    },
    m,
  );
  const empty = !hasContent;
  const showStop = empty && controls?.interruptibleRunId != null && queuedEdit === null;
  const showResume =
    empty && !showStop && !workspaceBlocked && queuedEdit === null && controls?.canResume === true;
  const compaction = useCompactBeforeSend(props.threadRef, composerKey, {
    enabled:
      props.run !== undefined &&
      props.onSend === undefined &&
      connected &&
      queuedEdit === null &&
      !showResume &&
      !(freshSession && local.offersFreshSession),
    selection: picks.selection,
    config: picks.config,
    idle: controls?.busy !== true && (controls?.queuedCount ?? 0) === 0,
  });
  const failureText = (cause: Cause.Cause<unknown>) => Cause.pretty(cause).split("\n")[0] ?? null;

  // Attachments upload with their progress in the strip, then leave the draft with the text.
  const send = async (followUp?: ActiveTurnComposerAction) => {
    if (!canSend) return;
    setError(null);
    const sending = attachments;
    const text = trimMessageText(draftRef.current);
    const records = composerDraftContext(composerKey, text);
    const approvals = props.run?.approvals ?? [];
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
    const sideChat = threadCommand ? parseSideChatCommand(text) : null;
    if (sideChat) {
      if (local.sideChatUnavailableReason !== null) {
        void showAlert("Side chat not started", local.sideChatUnavailableReason);
        return;
      }
      if (sideChat.prompt === "" && sending.length === 0 && records.length === 0) {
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
    let references: ReadonlyArray<ChatAttachment> = [];
    if (sending.length > 0 && props.onSend === undefined) {
      setUploading(true);
      const uploaded = await uploadAttachmentsForSend(environmentId, sending);
      setUploading(false);
      if (uploaded._tag === "Failed") {
        setError(uploaded.message);
        return;
      }
      references = uploaded.references;
    }
    const release = takeDraftAttachments(composerKey, environmentId, sending);
    const settle = (failure: string | null, restoreText = true) => {
      release();
      if (failure === null) {
        discardAttachmentFiles(sending);
        return;
      }
      setError(failure);
      if (restoreText) {
        restoreDraft(text, records);
      }
      restoreDraftAttachments(composerKey, environmentId, sending);
    };
    if (queuedEdit !== null) {
      const failure = await saveQueuedRunEdit(props.threadRef, text, references);
      if (failure === null) clearDraft();
      settle(failure, false);
      return;
    }
    clearDraft();
    editor.current?.blur();
    const context: OrchestrationMessageContext | undefined =
      records.length > 0 ? { version: 1, records } : undefined;
    if (sideChat) {
      const started = await startSideChat({
        source: props.threadRef,
        prompt: restoreAttachmentOnlyBootstrapPrompt(sideChat.prompt, references.length > 0),
        attachments: references,
        context,
        modelSelection: picks.selection,
        runtimeMode: picks.runtimeMode,
      });
      if (started._tag === "Failed") {
        settle(started.message ?? "Could not start a side chat.");
        return;
      }
      settle(null);
      navigation.push("Thread", {
        ...started.ref,
        title: m(msg("Side chat")),
        subtitle: "",
      });
      return;
    }
    if (props.onSend) {
      // Held until it answers, so an upload already running finishes for its send.
      const failure = await props.onSend(text, sending, context);
      if (failure === null) release();
      else settle(failure);
      return;
    }
    if (approvals.length > 0) {
      const declined = await declineForSend(props.threadRef, approvals, text);
      // Feedback answered the request with the text alone, so the attachments stay for later.
      if (declined === "responded") {
        release();
        restoreDraftAttachments(composerKey, environmentId, sending);
        return;
      }
      if (!declined) {
        release();
        restoreDraft(text, records);
        restoreDraftAttachments(composerKey, environmentId, sending);
        return;
      }
    }
    // Review comments ride on a send to the thread, after its text, like apps/mobile's draft chips.
    const reviewComments = takeReviewComments(props.threadRef, text);
    const mergedRecords = [...records, ...(reviewComments.context?.records ?? [])];
    // A redirect belongs to the approval it answers; the armed session waits for the next message.
    const freshContext = freshSession && local.offersFreshSession && approvals.length === 0;
    // A fresh session drops what a compaction would summarize; a picked follow-up mode sends as is.
    const compactFirst =
      !freshContext &&
      approvals.length === 0 &&
      followUp === undefined &&
      compaction.compactsOnSend(reviewComments.text);
    const result = await sendMessage({
      ...props.threadRef,
      text: reviewComments.text,
      attachments: references,
      ...(mergedRecords.length > 0 ? { context: { version: 1, records: mergedRecords } } : {}),
      ...(approvals.length > 0 ? { followUp: "steer" as const } : followUp ? { followUp } : {}),
      ...(controls ? { canSteer: controls.canSteer } : {}),
      ...(freshContext ? { freshContext: true } : {}),
      ...(compactFirst ? { compactFirst: true } : {}),
      modelSelection: picks.selection,
    });
    const failure =
      result === null
        ? "This thread is still loading."
        : result._tag === "Failure"
          ? failureText(result.cause)
          : null;
    if (failure !== null) reviewComments.restore();
    else {
      if (freshContext) setFreshSessionPending(composerKey, false);
      setKeepFullHistory(composerKey, false);
      const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(props.threadRef));
      const project = shell
        ? appAtomRegistry
            .get(environmentProjects.projectsAtom)
            .find(
              (entry) =>
                entry.environmentId === props.threadRef.environmentId &&
                entry.id === shell.projectId,
            )
        : undefined;
      armLiveActivityForLocalWork({
        environmentId: props.threadRef.environmentId,
        threadTitle: shell?.title || reviewComments.text.split("\n")[0]?.slice(0, 60) || "",
        projectTitle: project?.title ?? "",
      });
    }
    settle(failure);
  };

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
  const message = dictation.state.error ?? error ?? attachmentBlock;
  const compatibility = local.provider?.compatibilityAdvisory;
  const advisory =
    compatibility?.message &&
    (compatibility.status === "unsupported" || compatibility.status === "broken")
      ? { message: compatibility.message, broken: compatibility.status === "broken" }
      : null;
  const editable = !uploading && !savingEdit;
  const offeredPromptSuggestion =
    draft.length === 0 &&
    editable &&
    controls?.busy !== true &&
    queuedEdit === null &&
    !freshSession &&
    !transcribing
      ? (props.run?.promptSuggestion ?? null)
      : null;
  // apps/mobile's expanded editor: a multi-line draft takes the row and the controls move below.
  const expanded =
    textSize.expanded && (draft !== "" || offeredPromptSuggestion !== null) && !dictating;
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
    if (await addPastedTextAttachment({ key: composerKey, environmentId, text })) return;
    if (!wouldExceedInputLimit) insert();
    else {
      void showAlert(
        "Pasted text is too large for this message",
        "Remove some text or an attachment, then paste again.",
      );
    }
  };

  const insertCitation = (citation: AssistantCitation) => {
    const current = draftRef.current;
    const range = selection.current ?? { start: current.length, end: current.length };
    const prefix = range.start > 0 && !/\s/.test(current[range.start - 1]!) ? " " : "";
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
      return;
    }
    replaceDraft(next, range.start + inserted.length);
    editor.current?.focus();
  };
  const latestInsertCitation = useRef(insertCitation);
  useLayoutEffect(() => {
    latestInsertCitation.current = insertCitation;
  });

  // A citation chip opens AssistantCitationSheet; file/thread chips open their target.
  const openChip = (source: string, start: number, end: number) => {
    const cited = collectAssistantCitations(source)[0];
    if (cited !== undefined) {
      const citation = cited.citation;
      openAssistantCitationSheet({
        citation,
        onRemove: () => {
          const current = draftRef.current;
          const after = current[end] === " " ? end + 1 : end;
          const next = current.slice(0, start) + current.slice(after);
          replaceDraft(next, start);
        },
        onCommentChange: (comment) => {
          const current = draftRef.current;
          const updated = serializeAssistantCitation(
            withAssistantCitationComment(citation, comment),
          );
          const next = current.slice(0, start) + updated + current.slice(end);
          if (!assistantCitationDraftWithinLimit(next)) return;
          replaceDraft(next, start + updated.length);
        },
        canChangeComment: (comment) => {
          const current = draftRef.current;
          const updated = serializeAssistantCitation(
            withAssistantCitationComment(citation, comment),
          );
          return assistantCitationDraftWithinLimit(
            current.slice(0, start) + updated + current.slice(end),
          );
        },
        onOpenThread: (target) => {
          if (
            target.environmentId === props.threadRef.environmentId &&
            target.threadId === props.threadRef.threadId
          ) {
            return;
          }
          navigation.push("Thread", {
            environmentId: target.environmentId,
            threadId: target.threadId,
            title: "",
            subtitle: "",
          });
        },
      });
      return;
    }
    const reference = collectComposerContextReferences(source)[0];
    const found = reference
      ? readComposerDraft(composerKey).records.find(
          (entry) => entry.contextId === reference.contextId,
        )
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
      enabled={editable && !transcribing}
      supportsFiles={hasServerConfig}
      onPick={(source) => void pickDraftAttachments({ key: composerKey, environmentId, source })}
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
      <ModelChip threadRef={props.threadRef} compact={!expanded} />
      {expanded ? <View layout={{ flex: 1 }} /> : null}
      <ComposerSendPill large={usesLargeControls}>
        {/* apps/mobile hides dictation where no transcriber is available. */}
        {dictation.isAvailable ? (
          <ComposerSendPillSlot
            kind="mic"
            icon="mic"
            onPress={microphoneSettings ? openMicrophoneSettings : dictation.start}
            large={usesLargeControls}
          />
        ) : null}
        {showStop ? (
          <ComposerSendPillSlot
            kind="stop"
            onPress={() => props.run?.onStop()}
            large={usesLargeControls}
          />
        ) : showResume ? (
          <ComposerSendPillSlot
            kind="action"
            icon="play"
            onPress={() => void resume()}
            large={usesLargeControls}
            enabled={!resuming}
          />
        ) : (
          <SendButton
            presentation={presentation}
            large={usesLargeControls}
            enabled={canSend}
            onSend={(followUp) => void send(followUp)}
          />
        )}
      </ComposerSendPill>
    </>
  );
  return (
    <View
      ref={(view) => {
        if (view === null) return;
        draftLoaders.set(composerKey, (text) => latestReplaceDraft.current(text));
        citationInserters.set(composerKey, (citation) => latestInsertCitation.current(citation));
        return () => {
          draftLoaders.delete(composerKey);
          citationInserters.delete(composerKey);
        };
      }}
      layout={{
        position: "absolute",
        left: sides.left + 12,
        right: sides.right + 12,
        bottom: composerBottom,
        gap: 6,
      }}
    >
      <ComposerCommandMenu
        threadRef={props.threadRef}
        draftKey={composerKey}
        trigger={capturing || transcribing || !editable ? null : trigger}
        hasThread={props.run !== undefined}
        onEdit={menuEdit}
      />
      {props.accessory}
      {queuedEdit === null ? null : (
        <SurfaceFrame
          tokens={theme.surfaceTokens.card}
          cornerRadius={16}
          contentLayout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 6,
            paddingTop: 2,
            paddingBottom: 2,
          }}
        >
          <Icon name="pencil" size={12} color={theme.iconMuted} />
          <Text
            fontSize={12}
            color={theme.secondary}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ flex: 1 }}
          >
            {m(msg("Editing queued message"))}
          </Text>
          <Pressable
            onPress={() => {
              if (savingEdit) return;
              endQueuedRunEdit(props.threadRef);
              replaceDraft("");
              clearDraftAttachments(composerKey, environmentId);
            }}
            layout={{ height: 32, justifyContent: "center", paddingLeft: 10, paddingRight: 10 }}
          >
            <Text
              fontSize={13}
              fontWeight="medium"
              color={savingEdit ? theme.muted : theme.secondary}
            >
              {m(msg("Cancel"))}
            </Text>
          </Pressable>
        </SurfaceFrame>
      )}
      {advisory ? (
        <SurfaceFrame
          tokens={theme.surfaceTokens.card}
          cornerRadius={16}
          contentLayout={{
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Text fontSize={12} color={advisory.broken ? theme.danger : theme.secondary}>
            {advisory.message}
          </Text>
        </SurfaceFrame>
      ) : null}
      {modelUnavailable ? (
        <SurfaceFrame tokens={theme.surfaceTokens.card} cornerRadius={16}>
          <Pressable
            onPress={() => openModelPicker(props.threadRef)}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 9,
              paddingBottom: 9,
            }}
          >
            <Icon name="exclamationmark.circle" size={14} color={theme.iconMuted} />
            <Text
              fontSize={12}
              fontWeight="medium"
              color={theme.secondary}
              layout={{ flex: 1, minWidth: 0 }}
            >
              {m(msg("Model unavailable. Open model settings."))}
            </Text>
            <Icon name="chevron.right" size={11} color={theme.iconSubtle} />
          </Pressable>
        </SurfaceFrame>
      ) : null}
      {freshSession && local.offersFreshSession && queuedEdit === null && !redirectsApproval ? (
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
      {message === null ? null : microphoneSettings ? (
        <SurfaceFrame
          tokens={theme.surfaceTokens.card}
          cornerRadius={16}
          contentLayout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 8,
            paddingTop: 6,
            paddingBottom: 6,
          }}
        >
          <Text fontSize={12} color={theme.secondary} layout={{ flex: 1 }}>
            {message}
          </Text>
          <Button label={m(msg("Settings"))} tone="text" onPress={openMicrophoneSettings} />
        </SurfaceFrame>
      ) : (
        <SurfaceFrame
          tokens={theme.surfaceTokens.card}
          cornerRadius={16}
          contentLayout={{
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Text fontSize={12} color={theme.danger}>
            {message}
          </Text>
        </SurfaceFrame>
      )}
      {/* apps/mobile's surface: untinted glass on iOS; elevated card surface + border on Android. */}
      <View
        style={{
          cornerRadius: pillRadius,
          ...(Platform.OS === "android"
            ? {
                background: theme.composerSurface,
                borderWidth: 1,
                borderColor: theme.composerBorder,
              }
            : {
                boxShadow: [
                  { offsetX: 0, offsetY: 6, blurRadius: 28, color: theme.composerShadow },
                ],
              }),
        }}
      >
        <View style={{ cornerRadius: pillRadius }} layout={{ overflow: "hidden" }}>
          {/* Glass behind the row, 1 pt past the clip, which trims UIKit's edge highlight the
              way apps/mobile's clipped GlassSurface does. */}
          {Platform.OS === "android" ? null : (
            <LiquidGlassView
              interactive={false}
              isUserInteractionEnabled={false}
              layout={{ position: "absolute", top: -1, left: -1, right: -1, bottom: -1 }}
            />
          )}
          {/* One-line drafts carry their attachments in the bar, like apps/mobile. */}
          {(expanded && attachments.length > 0) || keptAttachments.length > 0 ? (
            <View layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 2 }}>
              <AttachmentStrip
                environmentId={environmentId}
                attachments={attachments}
                queued={keptAttachments}
                enabled={editable}
                onRemove={(id) => removeDraftAttachment(composerKey, environmentId, id)}
                onRemoveQueued={(id) => removeQueuedRunEditAttachment(props.threadRef, id)}
                onPreview={(id) => {
                  if (editable) previewDraftAttachments(attachments, id);
                }}
                onPreviewQueued={(attachment) => {
                  if (editable) openAttachment(navigation, props.threadRef, attachment);
                }}
              />
            </View>
          ) : null}
          <View
            layout={{
              minHeight,
              paddingLeft: rowPadding,
              paddingRight: rowPadding,
              paddingTop: rowPaddingVertical,
              paddingBottom: rowPaddingVertical,
            }}
          >
            <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 2 }}>
              {dictating ? (
                <>
                  <RoundButton icon="xmark" onPress={dictation.cancel} filled={false} />
                  <View
                    layout={{
                      flex: 1,
                      height: BUTTON,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 8,
                    }}
                  >
                    {phase === "recording" ? (
                      <>
                        <Waveform levels={dictation.levels} />
                        <Text fontSize={12} color={theme.muted} layout={{ minWidth: 34 }}>
                          {formatVoiceElapsed(dictation.elapsedSeconds)}
                        </Text>
                      </>
                    ) : (
                      <>
                        {transcribing ? <ActivityIndicator /> : null}
                        <Text
                          fontSize={13}
                          color={theme.muted}
                          numberOfLines={1}
                          iosRenderer="label"
                          layout={{ flexShrink: 1 }}
                        >
                          {resolveVoiceComposerPresentation(
                            dictation.state,
                            dictation.elapsedSeconds,
                            m,
                          ).statusLabel ?? undefined}
                        </Text>
                      </>
                    )}
                  </View>
                  {controls?.interruptibleRunId != null ? (
                    <ComposerSendPill large={usesLargeControls}>
                      <ComposerSendPillSlot
                        kind="stop"
                        onPress={() => props.run?.onStop()}
                        large={usesLargeControls}
                      />
                    </ComposerSendPill>
                  ) : null}
                  {transcribing ? (
                    <View layout={{ width: BUTTON, height: BUTTON }} />
                  ) : (
                    <RoundButton icon="checkmark" onPress={dictation.stop} filled />
                  )}
                </>
              ) : (
                <>
                  {expanded ? null : attachButton}
                  <ComposerEditor
                    placeholder={offeredPromptSuggestion ?? placeholder}
                    placeholderHint={
                      offeredPromptSuggestion === null ? undefined : m(msg("Space to use"))
                    }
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
                      const caret = selection.current?.end ?? text.length;
                      handle.setDocument(
                        { text, selectionStart: caret, selectionEnd: caret },
                        chipsFor(text),
                      );
                      return () => {
                        if (editor.current === handle) editor.current = null;
                        // A removed editor (dictation takes its place) reports no blur of its own.
                        props.onFocusChange?.(false);
                      };
                    }}
                    onChange={(state) => {
                      // Mobile has no Tab key; a leading space has no other use in an empty draft.
                      if (offeredPromptSuggestion !== null && state.text === " ") {
                        const end = offeredPromptSuggestion.length;
                        replaceDraft(offeredPromptSuggestion);
                        // UIKit places its caret after the typed space once this edit returns.
                        requestAnimationFrame(() => editor.current?.setSelection(end, end));
                        return;
                      }
                      draftRef.current = state.text;
                      setDraft(state.text);
                      setComposerDraftText(composerKey, state.text);
                      track(state.text, { start: state.selectionStart, end: state.selectionEnd });
                      editor.current?.setChips(state.text, chipsFor(state.text));
                    }}
                    onSelectionChange={(state) =>
                      track(state.text, { start: state.selectionStart, end: state.selectionEnd })
                    }
                    onSubmit={(alternate) =>
                      void send(
                        alternate && presentation.alternate !== null
                          ? presentation.alternate
                          : undefined,
                      )
                    }
                    onPasteImages={(fileURLs) => {
                      if (editable)
                        void addPastedImages({ key: composerKey, environmentId, fileURLs });
                    }}
                    onPasteText={(text, state) => void pasteText(text, state)}
                    onChipPress={openChip}
                    onContentSizeChange={(width, height, viewWidth) =>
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
                      )
                    }
                    layout={{
                      flex: 1,
                      // apps/mobile's INLINE_EDITOR_MIN_WIDTH: the draft keeps its share of the
                      // one-row composer unless attachments or the compaction control need it.
                      minWidth:
                        expanded || attachments.length > 0 || compactControl !== null ? 0 : "40%",
                      height: editorHeight,
                      // apps/mobile's inline editor starts 4 pt after the attach button.
                      marginLeft: expanded ? EXPANDED_TEXT_INSET - rowPadding : 2,
                      marginRight: expanded ? EXPANDED_TEXT_INSET - rowPadding : 0,
                    }}
                  />
                </>
              )}
              {dictating || expanded ? null : (
                <>
                  {attachments.length > 0 && keptAttachments.length === 0 ? (
                    <CompactAttachments
                      attachments={attachments}
                      environmentId={environmentId}
                      limit={splitExpanded ? 3 : 1}
                      {...(editable
                        ? {
                            onRemove: (id) => removeDraftAttachment(composerKey, environmentId, id),
                          }
                        : {})}
                      onPreview={(id) => {
                        if (editable) previewDraftAttachments(attachments, id);
                      }}
                    />
                  ) : null}
                  {trailingControls}
                </>
              )}
            </View>
            {expanded && !transcribing ? (
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                {attachButton}
                {trailingControls}
              </View>
            ) : null}
          </View>
        </View>
      </View>
      {operateDenied ? (
        <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 16, paddingRight: 16 }}>
          {m(msg("This connection cannot control this task. You can still edit your draft."))}
        </Text>
      ) : null}
    </View>
  );
}
