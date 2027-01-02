import { formatShortDateAndTime } from "@t3tools/client-runtime/clock-format";
import { preferencesAtom } from "../../state/preferences.ts";
import type { CaptainStatus } from "@t3tools/client-runtime/state/captain";
import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import {
  formatRecordingProofDuration,
  recordingProofFileName,
  summarizeRecordingProofCheckpoints,
  type RecordingProofReference,
} from "@t3tools/shared/recordingProof";
import { commandNotificationLabel } from "@t3tools/shared/toolActivity";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  type SubagentThreadTarget,
  subagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  resolveUserMessageFileCards,
  resolveUserMessageDelivery,
  resolveUserMessagePresentation,
  splitUserMessageFileQuotes,
  withoutVoiceReferences,
} from "@t3tools/client-runtime/user-message";
import {
  isJsonToolText,
  threadReadTarget,
  toolCallLines,
  turnItemDetailRevision,
  turnItemOutputText,
} from "@t3tools/client-runtime/work-log/item-detail";
import {
  formatItemFullDetail,
  formatLiveThoughtPreview,
  isContextCompactionActivityGroup,
  isContextHandoffActivityGroup,
  runFoldAgentsLink,
  type ThreadFeedActivity,
  type ThreadFeedEntry,
  type WorkRowCopyRequest,
  workEntryRowLabel,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  getQuestionAnswerHistory,
  userInputRequestQuestions,
} from "@t3tools/client-runtime/work-log/user-input";
import {
  resolveWorkEntryToolPresentation,
  type ToolGroupSummaryKind,
  toolGroupAction,
} from "@t3tools/client-runtime/work-log/presentation";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, type RunId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ReviewCommentContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestMessage } from "@t3tools/contracts/guestShare";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isThreadMoveMessage } from "@t3tools/contracts/orchestratorMcp";
import {
  assistantCitationLabel,
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { blankCodexQuestionFences } from "@t3tools/shared/codexQuestionBlocks";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, plural, part } from "gt-i18n";
import {
  createContext,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import type { View as NativeView } from "nitro-ui-renderer/hybrids";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openScheduledTask } from "../../navigation/rootNavigation.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import type { DraftAttachment } from "../../state/composerAttachments.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope, useScheduledTaskTitle } from "../../state/server.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { TABULAR_FONT } from "../../ui/fonts.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { Shimmer } from "../../ui/Shimmer.tsx";
import { colorWithAlpha, type Theme, useTheme } from "../../ui/theme.ts";
import { alert, prompt } from "../../ui/uikit.ts";
import { AgentRequestCard, isAgentRequestActivityGroup } from "./AgentRequestCards.tsx";
import { PendingAttachments, VoiceMessage } from "./AttachmentStrip.tsx";
import {
  FileQuoteCard,
  goToCitedMessage,
  openAssistantCitationSheet,
  citeSelection,
  openQuoteAssistantMessageSheet,
} from "./AssistantCitationSheet.tsx";
import { renderArtifactTemplate } from "./ArtifactTemplateCard.tsx";
import { ForkButton } from "./ForkButton.tsx";
import { GuestBubbleTint, GuestMessageName } from "./guestMessageStyle.tsx";
import { MessageMarkdown, useThreadLinkPress } from "./MessageMarkdown.tsx";
import { useLinkedThreadReach } from "./ThreadAgentsScreen.tsx";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { ToolActivityIconView, useMcpServerIcon } from "./ToolActivityIcon.tsx";
import {
  inlineReferencedAttachmentIds,
  userMessageMarkdown,
  withoutAssistantCitations,
  withSecretNames,
} from "./userMessageText.ts";
import { HomeWidgetCard } from "./HomeWidgetCard.tsx";
import { TimelineHtmlRender } from "./HtmlRender.tsx";
import { TimelineMcpApp } from "./McpApp.tsx";
import { useMcpSignIn } from "./McpSignInSheet.tsx";
import { ThreadGuestPendingMessage } from "./ThreadGuestShareBar.tsx";
import {
  ContextDividerLabel,
  ThreadHandoffRow,
  ThreadModelSwitchNote,
  ThreadMovedDivider,
} from "./ThreadHandoffRow.tsx";
import { ViewedImages } from "./ViewedImages.tsx";
import {
  AttachmentFileCard,
  AttachmentImage,
  isImageAttachment,
  isMediaAttachment,
  UserMessageMedia,
} from "./MessageAttachments.tsx";
import { SubagentProviderMark, useSubagentProvider, SubagentStatusDot } from "./SubagentMeta.tsx";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation.ts";
import { useTimelineEmbedWidth } from "./embedWidth.ts";
import { type WorktreeSetupCardProps, WorktreeSetupFoldChip } from "./WorktreeSetupCard.tsx";

/** What a row needs from the screen besides its own entry: toggles, copy and history. */
export interface TimelineActions {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly canQuote: boolean;
  readonly canQuoteBase: boolean;
  readonly onQuote: (citation: AssistantCitation) => void;
  /** The card of a template Codex saved, which fills the composer where the thread has one. */
  readonly renderTemplate: (template: CodexArtifactTemplate) => ReactNode;
  readonly copyWorkRow: (
    request: Omit<WorkRowCopyRequest, "fetchTurnItem">,
    onCopied?: (rowId: string) => void,
  ) => void;
  /** Takes a waiting message back into the composer. */
  readonly editPending: (messageId: MessageId) => void;
  readonly toggleRow: (rowId: string, groupId?: string) => void;
  readonly toggleGroup: (groupId: string) => void;
  readonly openAgents: () => void;
  readonly toggleFold: (runId: RunId, deferredWorkItemIds?: ReadonlyArray<string>) => void;
  readonly loadEarlier: () => void;
}

export const TimelineContext = createContext<TimelineActions | null>(null);

function useActions(): TimelineActions {
  const actions = useContext(TimelineContext);
  if (actions === null) throw new Error("Timeline rows render inside TimelineContext");
  return actions;
}

/**
 * The Cite handler of one message. Its identity has to hold across renders: the
 * memoized markdown below re-renders and rebinds its native listeners when it changes.
 */
function useCiteSelection(messageId: MessageId) {
  const { threadRef, canQuote, onQuote } = useActions();
  return useMemo(
    () => (canQuote ? citeSelection({ ...threadRef, messageId }, onQuote) : undefined),
    [canQuote, threadRef, messageId, onQuote],
  );
}

/** One feed entry as a list cell, with the screen state that changes how it draws. */
export interface TimelineRow {
  readonly entry: ThreadFeedEntry & {
    readonly pendingRecordings?: ReadonlyArray<DraftAttachment>;
    readonly pendingFiles?: ReadonlyArray<DraftAttachment>;
  };
  /** Expanded work rows among this entry's activities, joined, so a toggle redraws the cell. */
  readonly expandedRowIds: ReadonlyArray<string>;
  readonly showAssistantMeta: boolean;
  /** A steer straight after another steer; only the first of them is labelled. */
  readonly continuesSteer?: boolean;
  readonly compactionActive: boolean;
  readonly foldLoadFailed?: boolean;
  readonly worktreeSetupFold?: WorktreeSetupCardProps | null;
  /** The cached entry can be out of date while the thread checks in. */
  readonly dimmed?: boolean;
  /** The user's message waits on this device to be sent. */
  readonly waiting?: boolean;
  /** It was certainly not sent yet and can be taken back. */
  readonly editable?: boolean;
}

const messageTimeFormatters = {
  locale: createMessageTimeFormatter(undefined),
  "12-hour": createMessageTimeFormatter(false),
  "24-hour": createMessageTimeFormatter(true),
};

/** apps/mobile's message timestamp: time for today, with the day and month before that. */
function MessageTime(props: { readonly iso: string }) {
  const theme = useTheme();
  const format = useAtomValue(preferencesAtom, (preferences) => preferences.timestampFormat);
  return (
    <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
      {messageTimeFormatters[format](props.iso)}
    </Text>
  );
}

// apps/mobile's workRowSymbolName.
const ACTIVITY_SYMBOL: Record<ThreadFeedActivity["icon"], string> = {
  agent: "robot",
  alert: "exclamationmark.triangle",
  browser: "safari",
  check: "checkmark",
  command: "terminal",
  computer: "browser.app",
  code: "chevron.left.forwardslash.chevron.right",
  edit: "square.and.pencil",
  eye: "eye",
  globe: "globe",
  search: "magnifyingglass",
  stop: "stop.fill",
  hammer: "hammer",
  lock: "lock",
  message: "bubble.left",
  warning: "xmark",
  wrench: "wrench",
  zap: "bolt",
};

const SUMMARY_TOOL_SYMBOL = {
  browser: "safari",
  device: "iphone",
  "pull-request": "arrow.triangle.pull",
  "t3-code": "sparkles",
} as const;

// apps/mobile's toolGroupSummarySymbolName.
function summarySymbol(kind: ToolGroupSummaryKind): string {
  switch (kind) {
    case "pull-request":
    case "link-pr":
    case "unlink-pr":
    case "list-prs":
    case "watch-pr":
    case "unwatch-pr":
      return "arrow.triangle.pull";
    case "read":
      return "eye";
    case "edit":
      return "square.and.pencil";
    case "thread-create":
      return "bubble.left";
    case "command":
      return "terminal";
    case "device":
      return "iphone";
    case "browser":
    case "search":
      return "globe";
    case "file-search":
    case "code-search":
      return "magnifyingglass";
    case "other":
      return "wrench";
    case "reasoning":
      return "brain";
    case "agent-tool":
      return "robot";
    case "tone-tool":
      return "bolt";
    case "dynamic-tool":
    case "update":
    case "mixed":
      return "hammer";
  }
}

const COPY_FEEDBACK_MS = 1200;

const COPY_LAYOUT_28 = {
  width: 28,
  height: 28,
  alignItems: "center",
  justifyContent: "center",
} as const;
const COPY_LAYOUT_30 = {
  width: 30,
  height: 30,
  alignItems: "center",
  justifyContent: "center",
} as const;
const FLEX_ONE = { flex: 1 } as const;
const FLEX_ONE_MIN_ZERO = { flex: 1, minWidth: 0 } as const;
const FLEX_SHRINK = { flexShrink: 1 } as const;
const FLEX_SHRINK_MIN_ZERO = { flexShrink: 1, minWidth: 0 } as const;
const NO_SHRINK = { flexShrink: 0 } as const;
// A sender's thread title leaves at least half the header to the message's first line.
const AGENT_SENDER_LAYOUT = { flexShrink: 0, maxWidth: "50%" } as const;
const FLEX_GROW = { flexGrow: 1 } as const;
const ICON_SLOT = { width: 20 } as const;
const ICON_SLOT_TOP = { width: 20, paddingTop: 3 } as const;
const CHEVRON_SLOT = { width: 16, alignItems: "center" } as const;
const USER_OUTER_LAYOUT = {
  paddingLeft: 56,
  paddingRight: 16,
  paddingTop: 14,
  alignItems: "flex-end",
  gap: 6,
} as const;
const MOVED_NOTE_LAYOUT = { alignItems: "flex-end", paddingRight: 16 } as const;
const USER_ATTRIBUTION_LAYOUT = { marginRight: 4 } as const;
const USER_BUBBLE_LAYOUT = {
  gap: 8,
  paddingLeft: 14,
  paddingRight: 14,
  paddingTop: 10,
  paddingBottom: 10,
} as const;
const AUTOMATION_BUBBLE_COLLAPSED_LAYOUT = { maxWidth: "100%" } as const;
const AUTOMATION_BUBBLE_EXPANDED_LAYOUT = { alignSelf: "stretch" } as const;
const AUTOMATION_HEADER_LAYOUT = {
  minHeight: 40,
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  paddingLeft: 14,
  paddingRight: 14,
  paddingTop: 8,
  paddingBottom: 8,
} as const;
const AUTOMATION_BODY_LAYOUT = {
  gap: 8,
  paddingLeft: 14,
  paddingRight: 14,
  paddingBottom: 12,
} as const;
const AUTOMATION_META_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  marginRight: 2,
} as const;
const AUTOMATION_LINK_LAYOUT = {
  minHeight: 28,
  justifyContent: "center",
} as const;
const USER_META_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  marginRight: 2,
} as const;
const DELIVERY_BADGE_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 4 } as const;
const DELIVERY_NOTE_LAYOUT = {
  ...DELIVERY_BADGE_LAYOUT,
  justifyContent: "flex-end",
  marginTop: 4,
  marginRight: 2,
} as const;
const ASSISTANT_META_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 4 } as const;
const ASSISTANT_OUTER_META = {
  paddingLeft: 16,
  paddingRight: 16,
  paddingTop: 8,
  paddingBottom: 16,
  gap: 8,
} as const;
const ASSISTANT_OUTER_COMPACT = {
  paddingLeft: 16,
  paddingRight: 16,
  paddingTop: 8,
  paddingBottom: 4,
  gap: 8,
} as const;
const RUN_FOLD_OUTER = { paddingLeft: 16, paddingRight: 16, paddingTop: 4 } as const;
const RUN_FOLD_ROW = {
  minHeight: 40,
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  paddingLeft: 8,
  paddingRight: 8,
} as const;
const RUN_FOLD_DIVIDER = { height: 1, marginBottom: 4 } as const;
const RUN_FOLD_SKELETON_OUTER = {
  gap: 8,
  paddingLeft: 12,
  paddingRight: 12,
  paddingBottom: 10,
} as const;
const RUN_FOLD_SKELETON_ROW = {
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
} as const;
const RUN_FOLD_SKELETON_ICON = { width: 12, height: 12 } as const;
const RUN_FOLD_SKELETON_BARS = [
  { height: 10, width: "40%" },
  { height: 10, width: "60%" },
  { height: 10, width: "33%" },
] as const;
const WORK_TOGGLE_OUTER = { paddingLeft: 20, paddingRight: 16, gap: 2 } as const;
const WORK_TOGGLE_THOUGHT = { flexDirection: "row", alignItems: "flex-start", gap: 6 } as const;
const WORK_TOGGLE_ROW = {
  minHeight: 32,
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
} as const;
const WORK_READ_OUTER = { flexDirection: "row", alignItems: "center" } as const;
const WORK_READ_ROW = { ...WORK_TOGGLE_ROW, flex: 1 } as const;
const ACTIVITY_GROUP_CONT = { paddingLeft: 20, paddingRight: 16, paddingBottom: 0 } as const;
const ACTIVITY_GROUP_END = { paddingLeft: 20, paddingRight: 16, paddingBottom: 4 } as const;
const SENT_MESSAGE_OUTER = {
  paddingLeft: 16,
  paddingRight: 16,
  paddingBottom: 4,
  gap: 8,
} as const;

interface TimelineThemeStyles {
  readonly userBubble: { readonly background: string; readonly cornerRadius: 20 };
  readonly divider: { readonly background: string };
  readonly skeletonIcon: { readonly background: string; readonly cornerRadius: 4 };
  readonly skeletonBar: { readonly background: string; readonly cornerRadius: 5 };
}
const timelineThemeStyles = new WeakMap<Theme, TimelineThemeStyles>();
function getTimelineThemeStyles(theme: Theme): TimelineThemeStyles {
  let cached = timelineThemeStyles.get(theme);
  if (cached === undefined) {
    cached = {
      userBubble: { background: theme.userBubble, cornerRadius: 20 },
      divider: { background: theme.borderSubtle },
      skeletonIcon: { background: theme.subtleStrong, cornerRadius: 4 },
      skeletonBar: { background: theme.subtleStrong, cornerRadius: 5 },
    };
    timelineThemeStyles.set(theme, cached);
  }
  return cached;
}

/** apps/mobile's CopyTextButton: copies with a haptic and shows a checkmark for a moment. */
export const CopyButton = memo(function CopyButton(props: {
  readonly text: string;
  readonly size?: number;
  readonly title?: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const copied = copiedText === props.text && props.text.length > 0;
  const size = props.size ?? 28;
  const layout =
    size === 28
      ? COPY_LAYOUT_28
      : size === 30
        ? COPY_LAYOUT_30
        : {
            width: size,
            height: size,
            alignItems: "center" as const,
            justifyContent: "center" as const,
          };
  return (
    <Pressable
      onPress={() => {
        const text = props.text;
        if (text.length === 0) return;
        copyText(text);
        setCopiedText(text);
        setTimeout(
          () => setCopiedText((current) => (current === text ? null : current)),
          COPY_FEEDBACK_MS,
        );
      }}
      accessibilityTitle={copied ? m(msg("Copied")) : (props.title ?? m(msg("Copy message")))}
      layout={layout}
    >
      <Icon name={copied ? "checkmark" : "doc.on.doc"} size={13} color={theme.iconSubtle} />
    </Pressable>
  );
});

export function automationRowId(messageId: string): string {
  return `automation:${messageId}`;
}

/** Whether the message draws as a folded bubble: an automation's prompt or another agent's message. */
export function isAutomationMessage(
  message: Extract<ThreadFeedEntry, { type: "message" }>["message"],
): boolean {
  if (message.role !== "user" || isThreadMoveMessage(message)) return false;
  const { attribution } = resolveUserMessagePresentation(message);
  return attribution === "automation" || attribution === "agent";
}

function UserMessageBubbleContent(props: {
  readonly threadRef: ScopedThreadRef;
  readonly citations: ReturnType<typeof collectAssistantCitations>;
  readonly bubbleAttachments: ReadonlyArray<ChatAttachment>;
  readonly inlineAttachmentIds: ReadonlySet<string>;
  readonly bubbleViews: Map<string, NativeView>;
  readonly mediaWidth: number;
  readonly markdown: string | null;
  readonly text: string;
  readonly shown: string;
  readonly quotes: ReadonlyArray<{
    readonly record: ReviewCommentContextRecord;
    readonly start: number;
  }>;
  /** Inherited history (a side chat's parent) resolves its links in the thread it was sent in. */
  readonly reply: OrchestrationV2ProjectedTurnItem | undefined;
}) {
  const { workspaceRoot, threadRef } = useActions();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const theme = useTheme();
  const bubbleImages = props.bubbleAttachments.filter(isImageAttachment);
  return (
    <>
      {props.citations.length > 0 ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {props.citations.map((match) => (
            <Pressable
              key={`${match.start}:${match.end}`}
              onPress={() =>
                openAssistantCitationSheet({
                  citation: match.citation,
                  onOpenThread: (target) => goToCitedMessage(navigation, threadRef, target),
                })
              }
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 4,
                paddingBottom: 4,
              }}
              style={{
                background: colorWithAlpha(theme.userBubbleForeground, 0x20 / 255),
                cornerRadius: 10,
              }}
            >
              <Icon name="text.bubble" size={11} color={theme.userBubbleForeground} />
              <Text
                fontSize={12}
                fontWeight="medium"
                color={theme.userBubbleForeground}
                numberOfLines={1}
                iosRenderer="label"
                layout={FLEX_SHRINK}
              >
                {assistantCitationLabel(match.citation)}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {props.bubbleAttachments.map((attachment) =>
        isImageAttachment(attachment) ? (
          <AttachmentImage
            key={attachment.id}
            threadRef={props.threadRef}
            attachment={attachment}
            gallery={bubbleImages}
            views={props.bubbleViews}
            size={
              props.inlineAttachmentIds.size > 0
                ? { width: 96, height: 96 }
                : {
                    width: props.mediaWidth - 28,
                    height: Math.round((props.mediaWidth - 28) / 1.3),
                  }
            }
            cornerRadius={14}
            background={colorWithAlpha(theme.userBubbleForeground, 0x26 / 255)}
          />
        ) : (
          <AttachmentFileCard
            key={attachment.id}
            threadRef={props.threadRef}
            attachment={attachment}
            maxWidth={props.mediaWidth - 28}
          />
        ),
      )}
      {props.markdown !== null ? (
        <MessageMarkdown
          threadRef={props.threadRef}
          workspaceRoot={workspaceRoot}
          text={props.markdown}
          variant="userBubble"
          reply={props.reply}
        />
      ) : props.text.length > 0 ? (
        <Text fontSize={16} lineHeight={22} color={theme.userBubbleForeground}>
          {props.shown}
        </Text>
      ) : null}
      {props.quotes.map(({ record, start }) => (
        <FileQuoteCard key={start} record={record} />
      ))}
    </>
  );
}

/**
 * How a user message was sent and whether it arrived, drawn beside its time. As a `note` it is a
 * line of its own under an automation prompt, drawn only when there is a problem, as in apps/mobile.
 */
function DeliveryBadge(props: {
  readonly message: Extract<ThreadFeedEntry, { type: "message" }>["message"];
  readonly continuesSteer: boolean;
  readonly note?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const badge = resolveUserMessageIntentBadge(
    resolveUserMessageDelivery({
      intent: props.message.inputIntent,
      status: props.message.projectedItem?.item.status,
      continuesSteer: props.continuesSteer,
    }),
    m,
  );
  if (badge === null) return null;
  if (props.note === true && badge.problemLabel === undefined) return null;
  return (
    <View layout={props.note === true ? DELIVERY_NOTE_LAYOUT : DELIVERY_BADGE_LAYOUT}>
      {badge.label !== null ? (
        <Icon name="arrow.uturn.forward" size={12} color={theme.iconSubtle} />
      ) : null}
      {badge.label !== null ? (
        <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
          {badge.problemLabel === undefined ? badge.label : `${badge.label} ·`}
        </Text>
      ) : null}
      {badge.problemLabel !== undefined ? (
        <Text fontSize={12} fontWeight="medium" color={theme.danger}>
          {badge.problemLabel}
        </Text>
      ) : null}
      {props.note === true ? null : (
        <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
          ·
        </Text>
      )}
    </View>
  );
}

/**
 * Automation prompts are long, repeated runbooks, and another agent's messages are not the user's
 * own; a folded bubble keeps both out of the way, as apps/mobile's does.
 */
const AutomationMessage = memo(function AutomationMessage(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "message" }>;
  readonly expanded: boolean;
  readonly continuesSteer: boolean;
}) {
  const theme = useTheme();
  const styles = getTimelineThemeStyles(theme);
  const m = useMessages();
  const { threadRef, toggleRow } = useActions();
  const { message } = props.entry;
  const mediaWidth = Math.max(0, useTimelineEmbedWidth() - 40);
  const bubbleViews = useState(() => new Map<string, NativeView>())[0];
  const modelSwitch =
    message.projectedItem?.item.type === "user_message"
      ? message.projectedItem.item.modelSwitch
      : undefined;
  const presentation = resolveUserMessagePresentation(message);
  const taskTitle = useScheduledTaskTitle(threadRef.environmentId, presentation.scheduledTaskId);
  const body = splitUserMessageFileQuotes(
    withSecretNames(presentation.text),
    message.context?.records,
  );
  const citations = collectAssistantCitations(body.text);
  const withoutRefs = replaceComposerContextReferences(
    body.text,
    (reference) => reference.label || reference.kind,
  );
  // Copy takes the quoted text along; the bubble shows it as a chip instead.
  const copied = citations.length > 0 ? assistantCitationsToPlainText(withoutRefs) : withoutRefs;
  const shown = citations.length > 0 ? withoutAssistantCitations(withoutRefs) : withoutRefs;
  const text = shown.trim();
  const markdown = text.length > 0 ? userMessageMarkdown(body.text, shown) : null;
  const attachments = message.attachments ?? [];
  const inlineAttachmentIds = inlineReferencedAttachmentIds(message);
  const fromAgent = presentation.attribution === "agent";
  // A linked environment's agent sent it from a thread there.
  const sender =
    message.linkedSender ??
    (message.senderThreadId
      ? { environmentId: threadRef.environmentId, threadId: message.senderThreadId }
      : null);
  const senderShellTitle = useAtomValue(
    fromAgent && sender ? environmentThreadShells.quietThreadShellAtom(sender) : noThread,
    selectThreadTitle,
  );
  // A linked sender opens only from a client connected to its environment.
  const senderReachable = useAtomValue(
    environmentPresentations.presentationAtom(
      message.linkedSender?.environmentId ?? threadRef.environmentId,
    ),
    (presentation) => presentation !== null,
  );
  const openLink = useThreadLinkPress(threadRef);
  const firstLine = fromAgent
    ? composerFileLinksToPlainText(text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "")
    : text.split(/\r?\n/, 1)[0];
  const summary = (taskTitle ?? firstLine ?? "").trim().normalize("NFC");
  const hasBody =
    text.length > 0 || attachments.length > 0 || citations.length > 0 || body.quotes.length > 0;
  const rowId = automationRowId(message.id);
  const scheduledTaskId = presentation.scheduledTaskId;

  return (
    <View>
      <View layout={USER_OUTER_LAYOUT}>
        <View
          layout={
            props.expanded ? AUTOMATION_BUBBLE_EXPANDED_LAYOUT : AUTOMATION_BUBBLE_COLLAPSED_LAYOUT
          }
          style={styles.userBubble}
        >
          <Pressable onPress={() => toggleRow(rowId)} layout={AUTOMATION_HEADER_LAYOUT}>
            <Icon
              name={fromAgent ? "bubble.left.and.bubble.right" : "calendar.badge.clock"}
              size={14}
              color={theme.userBubbleForegroundMuted}
            />
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.userBubbleForegroundMuted}
              numberOfLines={1}
              iosRenderer="label"
              layout={fromAgent ? AGENT_SENDER_LAYOUT : NO_SHRINK}
            >
              {fromAgent
                ? senderShellTitle || message.linkedSender?.title.trim() || m(msg("Agent"))
                : m(msg("Automation"))}
            </Text>
            {summary.length > 0 ? (
              <Text
                fontSize={14}
                color={theme.userBubbleForeground}
                numberOfLines={1}
                iosRenderer="label"
                layout={props.expanded ? FLEX_ONE_MIN_ZERO : FLEX_SHRINK_MIN_ZERO}
              >
                {summary}
              </Text>
            ) : props.expanded ? (
              <View layout={FLEX_ONE} />
            ) : null}
            <Chevron expanded={props.expanded} collapsed="down" size={11} />
          </Pressable>
          {props.expanded && hasBody ? (
            <View layout={AUTOMATION_BODY_LAYOUT}>
              <UserMessageBubbleContent
                threadRef={threadRef}
                citations={citations}
                bubbleAttachments={attachments}
                inlineAttachmentIds={inlineAttachmentIds}
                bubbleViews={bubbleViews}
                mediaWidth={mediaWidth}
                markdown={markdown}
                text={text}
                shown={shown}
                quotes={body.quotes}
                reply={message.projectedItem}
              />
            </View>
          ) : null}
        </View>
        <DeliveryBadge message={message} continuesSteer={props.continuesSteer} note />
        {modelSwitch ? (
          <ThreadModelSwitchNote
            environmentId={threadRef.environmentId}
            modelSwitch={modelSwitch}
          />
        ) : null}
        {props.expanded ? (
          <View layout={AUTOMATION_META_LAYOUT}>
            {scheduledTaskId !== undefined ? (
              <Pressable
                onPress={() => openScheduledTask(threadRef.environmentId, scheduledTaskId)}
                layout={AUTOMATION_LINK_LAYOUT}
              >
                <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
                  {m(msg("Open automation"))}
                </Text>
              </Pressable>
            ) : null}
            {fromAgent && sender && senderReachable ? (
              <Pressable
                onPress={() => openLink(hostedThreadLink(sender))}
                layout={AUTOMATION_LINK_LAYOUT}
              >
                <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
                  {m(msg("Open thread"))}
                </Text>
              </Pressable>
            ) : null}
            <MessageTime iso={message.createdAt} />
            {copied.trim().length > 0 ? <CopyButton text={copied} /> : null}
          </View>
        ) : null}
      </View>
    </View>
  );
});

const UserMessage = memo(function UserMessage(props: {
  readonly entry: Extract<TimelineRow["entry"], { type: "message" }>;
  readonly continuesSteer: boolean;
  readonly waiting: boolean;
  readonly editable: boolean;
}) {
  const theme = useTheme();
  const styles = getTimelineThemeStyles(theme);
  const m = useMessages();
  const { threadRef, editPending } = useActions();
  const { message } = props.entry;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  // The column right of USER_OUTER_LAYOUT's 56 pt inset.
  const mediaWidth = Math.max(0, useTimelineEmbedWidth() - 40);
  const bubbleViews = useState(() => new Map<string, NativeView>())[0];
  const modelSwitch =
    message.projectedItem?.item.type === "user_message"
      ? message.projectedItem.item.modelSwitch
      : undefined;
  if (isThreadMoveMessage(message)) {
    return (
      <View>
        <ThreadMovedDivider
          fromEnvironmentId={message.linkedSender?.environmentId}
          toEnvironmentId={threadRef.environmentId}
        />
        {modelSwitch ? (
          <View layout={MOVED_NOTE_LAYOUT}>
            <ThreadModelSwitchNote
              environmentId={threadRef.environmentId}
              modelSwitch={modelSwitch}
            />
          </View>
        ) : null}
      </View>
    );
  }
  const presentation = resolveUserMessagePresentation(message);
  const body = splitUserMessageFileQuotes(
    withSecretNames(
      withoutVoiceReferences(presentation.text, message.context, message.attachments ?? []),
    ),
    message.context?.records,
  );
  const citations = collectAssistantCitations(body.text);
  // Context chips, such as review comments, read as their labels.
  const withoutRefs = replaceComposerContextReferences(
    body.text,
    (reference) => reference.label || reference.kind,
  );
  // Copy takes the quoted text along; the bubble shows it as a chip instead.
  const copied = citations.length > 0 ? assistantCitationsToPlainText(withoutRefs) : withoutRefs;
  const shown = citations.length > 0 ? withoutAssistantCitations(withoutRefs) : withoutRefs;
  const text = shown.trim();
  // Null for text that markdown would draw the same, which keeps its plain text node.
  const markdown = text.length > 0 ? userMessageMarkdown(body.text, shown) : null;
  const attachments = message.attachments ?? [];
  // apps/mobile: media stands above the bubble, and a message of only files is file cards.
  const standaloneMedia =
    presentation.attribution !== "agent" && presentation.attribution !== "guest";
  const media = standaloneMedia ? attachments.filter(isMediaAttachment) : [];
  const fileCards = standaloneMedia
    ? resolveUserMessageFileCards({
        text: presentation.text,
        attachments,
        context: message.context,
      })
    : null;
  const inlineAttachmentIds = inlineReferencedAttachmentIds(message);
  const bubbleAttachments =
    fileCards !== null
      ? []
      : // A referenced file reads as a plain label in the text, so its card stays to open it.
        attachments.filter((attachment) => !(standaloneMedia && isMediaAttachment(attachment)));
  const recordings = props.entry.pendingRecordings ?? [];
  const hasAttachments = recordings.length > 0 || bubbleAttachments.length > 0;
  const voiceOnly =
    standaloneMedia &&
    !body.text.trim() &&
    body.quotes.length === 0 &&
    hasAttachments &&
    bubbleAttachments.every((attachment) => voiceMessageDuration(attachment) !== null);
  return (
    <View>
      <View layout={USER_OUTER_LAYOUT}>
        {presentation.attribution === "t3code" ? (
          <Text
            fontSize={11}
            fontWeight="medium"
            color={theme.muted}
            layout={USER_ATTRIBUTION_LAYOUT}
          >
            {m(msg("Sent by T3 Code"))}
          </Text>
        ) : presentation.attribution === "guest" ? (
          <GuestMessageName name={presentation.guestName ?? m(msg("Guest"))} />
        ) : null}
        {props.entry.pendingFiles?.length ? (
          <PendingAttachments
            environmentId={threadRef.environmentId}
            attachments={props.entry.pendingFiles}
            maxWidth={mediaWidth}
          />
        ) : null}
        {media.length > 0 ? (
          <UserMessageMedia threadRef={threadRef} attachments={media} maxWidth={mediaWidth} />
        ) : null}
        {fileCards?.map((attachment) => (
          <AttachmentFileCard
            key={attachment.id}
            threadRef={threadRef}
            attachment={attachment}
            maxWidth={mediaWidth}
            download
          />
        ))}
        {fileCards === null &&
        (text.length > 0 || hasAttachments || citations.length > 0 || body.quotes.length > 0) ? (
          <View
            layout={voiceOnly ? { gap: 8 } : USER_BUBBLE_LAYOUT}
            style={voiceOnly ? undefined : styles.userBubble}
          >
            {presentation.attribution === "guest" ? <GuestBubbleTint /> : null}
            {recordings.map((recording, index) => (
              <Pressable
                key={recording.id}
                layout={{ alignSelf: "flex-start" }}
                onPress={() =>
                  navigation.push("ThreadAttachment", {
                    ...threadRef,
                    attachment: {
                      messageId: message.id,
                      recordingIndex: index,
                      name: recording.name,
                      mimeType: recording.mimeType,
                      sizeBytes: recording.sizeBytes,
                    },
                  })
                }
              >
                <VoiceMessage duration={voiceMessageDuration(recording)!} />
              </Pressable>
            ))}
            <UserMessageBubbleContent
              threadRef={threadRef}
              citations={citations}
              bubbleAttachments={bubbleAttachments}
              inlineAttachmentIds={inlineAttachmentIds}
              bubbleViews={bubbleViews}
              mediaWidth={mediaWidth}
              markdown={markdown}
              text={text}
              shown={shown}
              quotes={body.quotes}
              reply={message.projectedItem}
            />
          </View>
        ) : null}
        {modelSwitch ? (
          <ThreadModelSwitchNote
            environmentId={threadRef.environmentId}
            modelSwitch={modelSwitch}
          />
        ) : null}
        <View layout={USER_META_LAYOUT}>
          <DeliveryBadge message={message} continuesSteer={props.continuesSteer} />
          {props.waiting ? (
            <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
              {m(msg({ context: "message not yet sent" })`Pending`)}
            </Text>
          ) : (
            <MessageTime iso={message.createdAt} />
          )}
          {props.editable ? (
            <Pressable
              onPress={() => editPending(message.id)}
              accessibilityTitle={m(msg("Edit pending message"))}
              layout={COPY_LAYOUT_28}
            >
              <Icon name="square.and.pencil" size={13} color={theme.iconSubtle} />
            </Pressable>
          ) : null}
          {copied.trim().length > 0 ? <CopyButton text={copied} /> : null}
        </View>
      </View>
    </View>
  );
});

const noStreamingText = Atom.make<string | null>(null);
const noThread = Atom.make(null);
const selectThreadTitle = (shell: { readonly title: string } | null) => shell?.title.trim();

const AssistantMessage = memo(function AssistantMessage(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "message" }>;
  readonly showMeta: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef, workspaceRoot, canQuote, onQuote, renderTemplate } = useActions();
  const { message } = props.entry;
  const embedWidth = useTimelineEmbedWidth();
  const views = useState(() => new Map<string, NativeView>())[0];
  const itemId = message.projectedItem?.item.id;
  const liveText = useAtomValue(
    message.streaming && itemId !== undefined
      ? environmentThreadDetails.assistantMessageTextAtom(threadRef, itemId)
      : noStreamingText,
  );
  const onCite = useCiteSelection(message.id);
  const text = liveText ?? message.text;
  const shownText = useMemo(() => blankCodexQuestionFences(text), [text]);
  const attachments = message.attachments ?? [];
  const hasText = text.trim().length > 0;
  if (!hasText && attachments.length === 0) return null;
  return (
    <View layout={props.showMeta ? ASSISTANT_OUTER_META : ASSISTANT_OUTER_COMPACT}>
      {hasText ? (
        <MessageMarkdown
          threadRef={threadRef}
          workspaceRoot={workspaceRoot}
          text={shownText}
          streaming={message.streaming}
          mediaSizes={message.mediaSizes}
          onCite={onCite}
          reply={message.projectedItem}
          renderTemplate={renderTemplate}
        />
      ) : null}
      {attachments.map((attachment) =>
        isImageAttachment(attachment) ? (
          <AttachmentImage
            key={attachment.id}
            threadRef={threadRef}
            attachment={attachment}
            gallery={attachments.filter(isImageAttachment)}
            views={views}
            fitWidth={embedWidth}
            cornerRadius={14}
            background={theme.subtle}
          />
        ) : (
          <AttachmentFileCard
            key={attachment.id}
            threadRef={threadRef}
            attachment={attachment}
            maxWidth={embedWidth}
          />
        ),
      )}
      {props.showMeta ? (
        <View layout={ASSISTANT_META_LAYOUT}>
          <CopyButton text={text} size={30} />
          {canQuote && hasText ? (
            <Pressable
              onPress={() =>
                openQuoteAssistantMessageSheet({
                  environmentId: threadRef.environmentId,
                  threadId: threadRef.threadId,
                  messageId: message.id,
                  markdown: text,
                  onCite: onQuote,
                })
              }
              accessibilityTitle={m(msg("Quote message"))}
              layout={COPY_LAYOUT_30}
            >
              <Icon name="text.bubble" size={13} color={theme.iconSubtle} />
            </Pressable>
          ) : null}
          {message.projectedItem ? (
            <ForkButton threadRef={threadRef} projectedItem={message.projectedItem} />
          ) : null}
          <MessageTime iso={message.updatedAt} />
        </View>
      ) : null}
    </View>
  );
});

function Chevron(props: {
  readonly expanded: boolean;
  readonly collapsed: "right" | "down";
  readonly size: number;
}) {
  const theme = useTheme();
  return (
    <Icon
      name={
        props.expanded
          ? props.collapsed === "right"
            ? "chevron.down"
            : "chevron.up"
          : `chevron.${props.collapsed}`
      }
      size={props.size}
      color={theme.iconSubtle}
    />
  );
}

const RunFold = memo(function RunFold(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "run-fold" }>;
  readonly foldLoadFailed?: boolean;
  readonly worktreeSetupFold?: WorktreeSetupCardProps | null;
}) {
  const theme = useTheme();
  const styles = getTimelineThemeStyles(theme);
  const m = useMessages();
  const { threadRef, toggleFold, openAgents } = useActions();
  const { entry } = props;
  const agentsLink = runFoldAgentsLink(entry, m);
  const workingSince = entry.workingSince;
  const working = workingSince !== undefined;
  const nowMs = useSecondClock(working);
  const hasDeferredWork = (entry.deferredWorkItemIds?.length ?? 0) > 0;
  const error =
    !working && hasDeferredWork && props.foldLoadFailed === true
      ? m(msg("Couldn't load work. Tap to retry."))
      : null;
  const loading = !working && entry.expanded && hasDeferredWork && error === null;
  const label = working
    ? m(
        msg`Working for ${{
          duration: formatWholeSecondsDuration(
            toServerClock(threadRef.environmentId, nowMs) - Date.parse(workingSince),
            m,
          ),
        }}`,
      )
    : error === null
      ? entry.label
      : `${entry.label} · ${error}`;
  return (
    <View layout={RUN_FOLD_OUTER}>
      <View layout={RUN_FOLD_ROW}>
        {entry.agentsOnly ? null : (
          <Pressable
            onPress={() => {
              if (!working || entry.agents) toggleFold(entry.runId, entry.deferredWorkItemIds);
            }}
            layout={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}
          >
            <Text
              {...(working ? { font: TABULAR_FONT } : {})}
              fontSize={14}
              fontWeight="medium"
              color={theme.muted}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={FLEX_SHRINK}
            >
              {label}
            </Text>
            {working && !entry.agents ? null : (
              <Chevron expanded={entry.expanded} collapsed="right" size={13} />
            )}
          </Pressable>
        )}
        {agentsLink ? (
          <>
            {!entry.agentsOnly ? <View layout={FLEX_GROW} /> : null}
            <Pressable
              onPress={openAgents}
              layout={{
                minHeight: 40,
                maxWidth: "52%",
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
              }}
            >
              {agentsLink.active ? <SubagentStatusDot tone="working" /> : null}
              <Text
                fontSize={14}
                fontWeight="medium"
                color={agentsLink.active ? theme.foreground : theme.muted}
                numberOfLines={1}
                iosRenderer="core-text"
                layout={FLEX_SHRINK}
              >
                {agentsLink.label}
              </Text>
              <Icon name="chevron.right" size={12} color={theme.iconSubtle} />
            </Pressable>
          </>
        ) : null}
        {props.worktreeSetupFold ? (
          <>
            <View layout={FLEX_GROW} />
            <WorktreeSetupFoldChip {...props.worktreeSetupFold} />
          </>
        ) : null}
      </View>
      {loading ? (
        <View layout={RUN_FOLD_SKELETON_OUTER}>
          {RUN_FOLD_SKELETON_BARS.map((barLayout) => (
            <View key={barLayout.width} layout={RUN_FOLD_SKELETON_ROW}>
              <View layout={RUN_FOLD_SKELETON_ICON} style={styles.skeletonIcon} />
              <View layout={barLayout} style={styles.skeletonBar} />
            </View>
          ))}
        </View>
      ) : null}
      <View layout={RUN_FOLD_DIVIDER} style={styles.divider} />
    </View>
  );
});

const SHIMMER_SLOT = { flex: 1, flexDirection: "row", alignItems: "center", minWidth: 0 } as const;
const SHIMMER_CONTENT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  flexShrink: 1,
  minWidth: 0,
} as const;
const SHRINK = { flexShrink: 1 } as const;

/** apps/mobile's ShimmeringWorkContent: a live row's icon and label, muted with a foreground sweep. */
function ShimmerWorkContent(props: {
  readonly active: boolean;
  readonly label: string;
  readonly icon: string;
  /** Sits in the work log's fixed-width icon column. */
  readonly iconSlot?: boolean;
  /** The tool's own image, drawn in place of `icon` once it has loaded. */
  readonly toolIcon?: ToolActivityIcon | undefined;
  readonly environmentId?: EnvironmentId;
}) {
  const theme = useTheme();
  const copy = (highlighted: boolean) => {
    const color = highlighted ? theme.foreground : theme.iconSubtle;
    const icon =
      props.toolIcon && props.environmentId ? (
        <ToolActivityIconView
          environmentId={props.environmentId}
          icon={props.toolIcon}
          fallback={props.icon}
          color={color}
        />
      ) : (
        <Icon name={props.icon} size={14} color={color} />
      );
    return (
      <View layout={SHIMMER_CONTENT}>
        {props.iconSlot ? <View layout={ICON_SLOT}>{icon}</View> : icon}
        <Text
          fontSize={14}
          color={highlighted ? theme.foreground : theme.muted}
          numberOfLines={1}
          iosRenderer="label"
          layout={SHRINK}
        >
          {props.label}
        </Text>
      </View>
    );
  };
  return (
    <View layout={SHIMMER_SLOT}>
      <Shimmer active={props.active} base={copy(false)} highlight={copy(true)} />
    </View>
  );
}

const ThinkingRow = memo(function ThinkingRow(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "thinking" }>;
}) {
  const m = useMessages();
  const { threadRef } = useActions();
  const { streamingSource } = props.entry;
  const liveText = useAtomValue(
    streamingSource !== undefined
      ? streamingSource.type === "reasoning"
        ? environmentThreadDetails.reasoningTextAtom(threadRef, streamingSource.itemId)
        : environmentThreadDetails.assistantMessageTextAtom(threadRef, streamingSource.itemId)
      : noStreamingText,
  );
  const liveLabel = liveText !== null ? formatLiveThoughtPreview(liveText) || undefined : undefined;
  const label =
    props.entry.providerStartingLabel ?? liveLabel ?? props.entry.label ?? m(msg("Thinking"));
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 32,
        paddingLeft: 22,
        paddingRight: 16,
      }}
    >
      <ShimmerWorkContent
        active
        label={label}
        icon={props.entry.waitingOnSubagents ? "robot" : "brain"}
      />
    </View>
  );
});

const WorkToggle = memo(function WorkToggle(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "work-toggle" }>;
}) {
  const theme = useTheme();
  const { threadRef, toggleGroup } = useActions();
  const { entry } = props;
  const liveReasoningText = useAtomValue(
    entry.streamingThoughtItemId !== undefined
      ? environmentThreadDetails.reasoningTextAtom(threadRef, entry.streamingThoughtItemId)
      : noStreamingText,
  );
  const thought =
    liveReasoningText !== null
      ? formatLiveThoughtPreview(liveReasoningText) || entry.thought
      : entry.thought;
  const serverIcon = useMcpServerIcon(
    threadRef.environmentId,
    entry.toolIcon === undefined ? entry.toolSourceKey : undefined,
  );
  const icon = entry.toolSurface
    ? (ACTIVITY_SYMBOL[entry.toolSurface as ThreadFeedActivity["icon"]] ??
      summarySymbol(entry.summaryKind))
    : summarySymbol(entry.summaryKind);
  return (
    <View layout={WORK_TOGGLE_OUTER}>
      {thought ? (
        <Pressable onPress={() => toggleGroup(entry.groupId)} layout={WORK_TOGGLE_THOUGHT}>
          <View layout={ICON_SLOT_TOP}>
            <Icon name="brain" size={14} color={theme.iconSubtle} />
          </View>
          <Text fontSize={14} color={theme.muted} numberOfLines={4} layout={FLEX_ONE}>
            {thought}
          </Text>
        </Pressable>
      ) : null}
      <Pressable onPress={() => toggleGroup(entry.groupId)} layout={WORK_TOGGLE_ROW}>
        <ShimmerWorkContent
          active={entry.shimmer}
          label={entry.summary}
          icon={entry.summaryToolIcon ? SUMMARY_TOOL_SYMBOL[entry.summaryToolIcon] : icon}
          iconSlot
          toolIcon={entry.toolIcon ?? serverIcon}
          environmentId={threadRef.environmentId}
        />
        <Chevron expanded={entry.expanded} collapsed="down" size={11} />
      </Pressable>
    </View>
  );
});

function detailTarget(environmentId: EnvironmentId, row: OrchestrationV2ProjectedTurnItem) {
  return orchestrationEnvironment.turnItem({
    environmentId,
    input: {
      threadId: row.sourceThreadId,
      itemId: row.sourceItemId,
      revision: turnItemDetailRevision(row.item),
    },
  });
}

// The list cell grows with its text; the tail keeps long output from taking the screen.
const OUTPUT_TAIL_LINES = 40;

function tail(text: string): string {
  const lines = text.split("\n");
  return lines.length <= OUTPUT_TAIL_LINES
    ? text
    : `…\n${lines.slice(-OUTPUT_TAIL_LINES).join("\n")}`;
}

export function DetailText(props: {
  readonly text: string;
  readonly tone?: "muted" | "foreground" | "danger";
}) {
  const theme = useTheme();
  const color =
    props.tone === "danger"
      ? theme.danger
      : props.tone === "foreground"
        ? theme.foreground
        : theme.muted;
  return (
    <Text fontSize={12} lineHeight={17} color={color}>
      {tail(props.text)}
    </Text>
  );
}

type DetailResult = ReturnType<typeof detailTarget> extends Atom.Atom<infer R> ? R : never;

/** Reads the row's settled detail from the server while it is open. */
function FetchedWorkRowDetail(props: { readonly row: ThreadFeedActivity }) {
  const { threadRef } = useActions();
  const fetched = useAtomValue(detailTarget(threadRef.environmentId, props.row.projectedItem));
  return <WorkRowDetail row={props.row} fetched={fetched} />;
}

/** A work row's expanded body: the call, then its full detail or fetched output (apps/mobile's). */
function WorkRowDetail(props: {
  readonly row: ThreadFeedActivity;
  readonly fetched: DetailResult | null;
  readonly liveReasoningText?: string | null;
}) {
  const { row } = props;
  const m = useMessages();
  const { threadRef, workspaceRoot } = useActions();
  const theme = useTheme();
  const answer = row.workEntry.questionAnswer;
  if (answer) {
    const questions = userInputRequestQuestions(row.projectedItem.item);
    const { entries } = getQuestionAnswerHistory(answer, questions, m);
    return (
      <View layout={{ paddingLeft: 26, paddingTop: 8, paddingBottom: 4, gap: 8 }}>
        {entries.map(({ id, question, text, attachments }) => (
          <View key={id} layout={{ gap: 4 }}>
            {question ? (
              <Text fontSize={14} color={theme.muted}>
                {question}
              </Text>
            ) : null}
            {text ? (
              <Text fontSize={14} color={theme.foreground} layout={{ marginLeft: 12 }}>
                {text}
              </Text>
            ) : null}
            {attachments.map((attachment) => (
              <Text key={attachment.id} fontSize={14} color={theme.foreground}>
                {attachment.name}
              </Text>
            ))}
          </View>
        ))}
      </View>
    );
  }
  const fetched = props.fetched ?? AsyncResult.initial();
  const fetchedItem =
    AsyncResult.isSuccess(fetched) && fetched.value !== null ? (fetched.value.item ?? null) : null;
  const reasoning = row.projectedItem.item.type === "reasoning" ? row.projectedItem.item : null;
  if (reasoning) {
    const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
    const text =
      fetchedReasoning !== null
        ? fetchedReasoning.text
        : (props.liveReasoningText ?? reasoning.text);
    const status =
      !row.fetchesDetail || fetchedReasoning !== null
        ? null
        : AsyncResult.isFailure(fetched)
          ? m(msg("Couldn't load output."))
          : AsyncResult.isSuccess(fetched)
            ? m(msg("Output is no longer available."))
            : m(msg("Loading output…"));
    return (
      <View layout={{ paddingLeft: 28, paddingTop: 4, paddingBottom: 4, gap: 6 }}>
        {text ? (
          <MessageMarkdown
            threadRef={threadRef}
            workspaceRoot={workspaceRoot}
            text={text}
            streaming={reasoning.streaming}
            renderTemplate={renderArtifactTemplate}
          />
        ) : null}
        {status ? <DetailText text={status} /> : null}
      </View>
    );
  }
  const isRead = toolGroupAction(row.workEntry) === "read";
  const shown = fetchedItem ?? row.projectedItem.item;
  const call =
    !isRead && shown.type === "command_execution"
      ? toolCallLines({ command: shown.input })
      : !isRead && shown.type === "dynamic_tool"
        ? toolCallLines({ args: shown.input })
        : shown.type === "file_search"
          ? toolCallLines({ args: { pattern: shown.pattern } })
          : shown.type === "web_search"
            ? toolCallLines({ args: { query: shown.patterns?.join(", ") } })
            : null;
  const fullDetail =
    !call && !(shown.type === "notification" && row.fetchesDetail)
      ? fetchedItem && !isRead
        ? formatItemFullDetail(row.projectedItem, fetchedItem)
        : row.getFullDetail()
      : null;
  const output =
    shown.type === "file_search" || shown.type === "web_search"
      ? turnItemOutputText(shown)
      : fetchedItem
        ? (turnItemOutputText(fetchedItem) ??
          (fetchedItem.type === "notification"
            ? fetchedItem.summary
            : fullDetail
              ? null
              : m(msg("No output."))))
        : AsyncResult.isFailure(fetched)
          ? m(msg("Couldn't load output."))
          : row.fetchesDetail
            ? AsyncResult.isSuccess(fetched)
              ? m(msg("Output is no longer available."))
              : m(msg("Loading output…"))
            : null;
  const exitCode =
    call && shown.type === "command_execution" && shown.exitCode ? shown.exitCode : null;
  const lines = call
    ? [
        call.command,
        ...(call.args ?? []).map(({ key, text, inlineJson }) =>
          !inlineJson && isJsonToolText(text) ? `${key}\n${text}` : `${key} ${text}`,
        ),
        call.argsText,
      ].filter((line): line is string => Boolean(line))
    : [];
  return (
    <View layout={{ paddingLeft: 28, paddingTop: 2, paddingBottom: 4, gap: 6 }}>
      {lines.map((line) => (
        <DetailText key={line} text={line} tone="foreground" />
      ))}
      {fullDetail ? <DetailText text={fullDetail} /> : null}
      {output ? <DetailText text={output} /> : null}
      {shown.type === "command_execution" && shown.savedOutputPath !== undefined ? (
        <CommandOutputNotice path={shown.savedOutputPath} />
      ) : null}
      {exitCode === null ? null : <DetailText text={`exit ${exitCode}`} tone="danger" />}
    </View>
  );
}

export function CommandOutputNotice({ path }: { path: string | null }) {
  const m = useMessages();
  const [copied, setCopied] = useState(false);
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
      <DetailText text={m(msg("Output truncated"))} />
      {path ? (
        <Button
          tone="text"
          label={copied ? m(msg("Copied")) : m(msg("Copy log path"))}
          onPress={() => {
            copyText(path);
            setCopied(true);
            setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
          }}
        />
      ) : null}
    </View>
  );
}

// A row unmounts when its thread is closed, so a sent retry is kept here until its outcome shows.
const sentSetupRetriesAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);

/** apps/mobile's Retry under a worktree setup that failed or was stopped, while it can still run. */
function WorkspacePreparationRetry({ runId }: { readonly runId: RunId }) {
  const m = useMessages();
  const { threadRef } = useActions();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  // Each failure or stop has its own completedAt, so it names the attempt this button retries.
  const stoppedAtAtom = useMemo(
    () =>
      Atom.make((get) => {
        const thread = get(environmentThreadDetails.quietThreadAtom(threadRef));
        const run = thread?.projection.runs.find((candidate) => candidate.id === runId);
        return thread &&
          run &&
          workspacePreparationRetryRunIds([run], thread.projection.turnItems).size
          ? (run.completedAt?.epochMilliseconds ?? null)
          : null;
      }),
    [threadRef, runId],
  );
  const stoppedAt = useAtomValue(stoppedAtAtom);
  const stop = `${scopedThreadKey(threadRef)}:${runId}:${stoppedAt}`;
  const sent = useAtomValue(sentSetupRetriesAtom, (stops) => stops.has(stop));
  if (!canOperate || stoppedAt === null) return null;
  const retry = async () => {
    const stops = appAtomRegistry.get(sentSetupRetriesAtom);
    if (stops.has(stop)) return;
    appAtomRegistry.set(sentSetupRetriesAtom, new Set([...stops, stop]));
    const unlock = () => {
      unsubscribe();
      appAtomRegistry.update(
        sentSetupRetriesAtom,
        (current) => new Set([...current].filter((sentStop) => sentStop !== stop)),
      );
    };
    // The thread can show the outcome after the reply, so a sent retry stays locked until then.
    const unsubscribe = appAtomRegistry.subscribe(stoppedAtAtom, unlock);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.retryWorkspacePreparation,
      { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId, runId } },
      { reportFailure: false },
    );
    if (result._tag !== "Failure") return;
    unlock();
    if (isAtomCommandInterrupted(result)) return;
    alert(
      mNow(msg("Could not resume thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), mNow) ?? mNow(msg("Try again.")),
    );
  };
  return (
    <View layout={{ flexDirection: "row", marginLeft: 26, paddingTop: 6, paddingBottom: 4 }}>
      <Button
        label={m(msg("Retry"))}
        icon="arrow.clockwise"
        compact
        disabled={sent}
        onPress={() => void retry()}
      />
    </View>
  );
}

function ErrorRow(props: { readonly row: ThreadFeedActivity }) {
  const timeFormat = useAtomValue(preferencesAtom, (prefs) => prefs.timestampFormat);
  const theme = useTheme();
  const m = useMessages();
  const { copyWorkRow } = useActions();
  const item = props.row.projectedItem.item;
  if (item.type !== "error") return null;
  const warning = item.failure.class === "usage_limit";
  const resetAt = item.failure.resetAt;
  const resetTime = resetAt
    ? `${formatShortDateAndTime(resetAt, timeFormat)} (${new Intl.DateTimeFormat().resolvedOptions().timeZone})`
    : null;
  const label = warning
    ? resetTime
      ? m(msg`Usage limit reached. Retry after ${{ resetTime }}.`)
      : m(msg("Usage limit reached."))
    : props.row.summary;
  const color = warning ? theme.warningForeground : theme.danger;
  const verificationUrl = item.failure.verificationUrl;
  const errorRow = (
    <Pressable
      onPress={() => {}}
      onLongPress={() => copyWorkRow({ row: props.row, fetchedItem: null, isRead: false })}
      layout={{ paddingTop: 4, paddingBottom: 4, gap: 2 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View layout={{ width: 20 }}>
          <Icon name="exclamationmark.circle" size={14} color={color} />
        </View>
        <Text fontSize={14} fontWeight="medium" color={color} layout={{ flex: 1 }}>
          {label}
        </Text>
        <Text fontSize={12} color={theme.muted}>
          {formatShortDateAndTime(props.row.createdAt, timeFormat)}
        </Text>
      </View>
      {warning ? null : (
        <Text fontSize={14} color={theme.foreground} layout={{ marginLeft: 26 }}>
          {item.failure.message}
        </Text>
      )}
    </Pressable>
  );
  if (
    item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
    item.runId !== null
  ) {
    return (
      <View>
        {errorRow}
        <WorkspacePreparationRetry runId={item.runId} />
      </View>
    );
  }
  return verificationUrl === undefined ? (
    errorRow
  ) : (
    <View>
      {errorRow}
      <View layout={{ flexDirection: "row", marginLeft: 26, paddingTop: 6, paddingBottom: 4 }}>
        <Button
          label={m(msg("Verify Google account"))}
          tone="secondary"
          compact
          onPress={() => openUrl(verificationUrl)}
        />
      </View>
    </View>
  );
}

/** Opens an agent's thread as its rows do: in the inspector where the layout has one, else pushed. */
function useOpenAgentThread() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  return (target: SubagentThreadTarget, title: string) => {
    const { environmentId, threadId, linked } = target;
    if (linked !== undefined) {
      const params = { ...linked, environmentId, threadId, title };
      if (openInspectorPreview !== null) openInspectorPreview({ type: "linkedThread", ...params });
      else navigation.push("LinkedThread", params);
      return;
    }
    if (openInspectorPreview !== null) {
      openInspectorPreview({ type: "thread", environmentId, threadId, title });
    } else {
      navigation.push("Thread", { environmentId, threadId, title, subtitle: "" });
    }
  };
}

/** apps/mobile's ThreadReadWorkLogLink: the arrow on a thread-read row that opens the thread read. */
function ThreadReadLink(props: { readonly target: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef } = useActions();
  const openLink = useThreadLinkPress(threadRef);
  return (
    <Pressable
      onPress={() => openLink(hostedThreadLink(props.target))}
      accessibilityTitle={m(msg("Open thread"))}
      layout={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="arrow.up.right" size={12} color={theme.iconSubtle} />
    </Pressable>
  );
}

const WorkRow = memo(function WorkRow(props: {
  readonly row: ThreadFeedActivity;
  readonly expanded: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { copyWorkRow, toggleRow, threadRef } = useActions();
  const { row, expanded } = props;
  const [copiedRowId, setCopiedRowId] = useState<string | null>(null);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyFeedbackTimerRef.current !== null) {
        clearTimeout(copyFeedbackTimerRef.current);
        copyFeedbackTimerRef.current = null;
      }
    };
  }, []);
  const copied = copiedRowId === row.id;
  const item = row.projectedItem.item;
  const liveReasoningText = useAtomValue(
    row.lifecycleStatus === "inProgress" && item.type === "reasoning" && item.streaming
      ? environmentThreadDetails.reasoningTextAtom(threadRef, item.id)
      : noStreamingText,
  );
  // apps/mobile's thread-read row: named after the thread it read, with an arrow that opens it.
  const readTarget = threadReadTarget(item, threadRef.environmentId);
  const readShellTitle = useAtomValue(
    readTarget === null ? noThread : environmentThreadShells.quietThreadShellAtom(readTarget.ref),
    selectThreadTitle,
  );
  const readTitle = readShellTitle || readTarget?.title;
  const mcpSignIn = useMcpSignIn(threadRef.environmentId, item);
  const sourceIcon = row.workEntry.toolIcon ?? row.workEntry.toolSource?.icon;
  // The icon T3 found for the row's MCP server, when the provider sent none.
  const serverIcon = useMcpServerIcon(
    threadRef.environmentId,
    sourceIcon === undefined ? row.workEntry.toolSource?.key : undefined,
  );
  const toolImage = sourceIcon ?? serverIcon;
  const openAgentThread = useOpenAgentThread();
  if (item.type === "error" && item.status === "failed") return <ErrorRow row={row} />;
  const workEntry =
    liveReasoningText !== null && liveReasoningText !== row.workEntry.detail
      ? { ...row.workEntry, detail: liveReasoningText }
      : row.workEntry;
  const tool = resolveWorkEntryToolPresentation(workEntry);
  // A finished agent's notice opens that agent's thread instead of expanding.
  const notifiedThreadId =
    item.type === "notification" ? notificationChildThreadId(item.source) : undefined;
  const answer = workEntry.questionAnswer;
  const answerPreview = answer
    ? getQuestionAnswerHistory(answer, userInputRequestQuestions(item), m).preview
    : null;
  const label = readTitle || (row.groupStandIn?.label ?? workEntryRowLabel(workEntry, expanded, m));
  const commandNotice =
    !expanded && item.type === "notification" && item.summary === label
      ? commandNotificationLabel(item)
      : undefined;
  const usageLimit =
    item.type === "error" && item.failure.class === "usage_limit" && item.status !== "completed";
  const destructive =
    item.type !== "system_notice" &&
    !usageLimit &&
    (row.icon === "alert" || row.icon === "warning");
  const failed = row.status === "failure";
  const toolIcon = tool?.icon;
  const icon = item.type === "reasoning" ? "brain" : (toolIcon ?? ACTIVITY_SYMBOL[row.icon]);
  const tone = usageLimit ? theme.warningForeground : destructive ? theme.closed : undefined;
  const glyphColor = tone ?? (failed ? colorWithAlpha(theme.danger, 0x66 / 255) : theme.iconSubtle);
  // A sign-in notice opens its sheet instead; signed in or turned off, it is an ordinary row again.
  const opensMcpSignIn = mcpSignIn !== null && !mcpSignIn.signedIn && !mcpSignIn.turnedOff;
  const canExpand = row.canExpand && notifiedThreadId === undefined && !opensMcpSignIn;
  const header = (
    <Pressable
      onPress={() => {
        if (notifiedThreadId !== undefined) {
          const target = { environmentId: threadRef.environmentId, threadId: notifiedThreadId };
          openAgentThread(
            target,
            appAtomRegistry.get(environmentThreadShells.threadShellAtom(target))?.title ?? "",
          );
        } else if (opensMcpSignIn) mcpSignIn.open();
        else if (canExpand) toggleRow(row.id, row.groupStandIn?.groupId);
      }}
      onLongPress={() => {
        const cached =
          expanded && row.fetchesDetail
            ? appAtomRegistry.get(detailTarget(threadRef.environmentId, row.projectedItem))
            : null;
        const fetchedItem =
          cached !== null && AsyncResult.isSuccess(cached) && cached.value !== null
            ? (cached.value.item ?? null)
            : item.type === "reasoning" &&
                liveReasoningText !== null &&
                liveReasoningText !== item.text
              ? { ...item, text: liveReasoningText }
              : null;
        copyWorkRow(
          {
            row,
            fetchedItem,
            isRead: toolGroupAction(row.workEntry) === "read",
          },
          (copiedId) => {
            if (!mountedRef.current) return;
            setCopiedRowId(copiedId);
            if (copyFeedbackTimerRef.current !== null) {
              clearTimeout(copyFeedbackTimerRef.current);
            }
            copyFeedbackTimerRef.current = setTimeout(() => {
              copyFeedbackTimerRef.current = null;
              if (mountedRef.current) {
                setCopiedRowId((current) => (current === copiedId ? null : current));
              }
            }, COPY_FEEDBACK_MS);
          },
        );
      }}
      layout={readTarget !== null && readTitle ? WORK_READ_ROW : WORK_TOGGLE_ROW}
    >
      {row.live && !expanded ? (
        <ShimmerWorkContent
          active
          label={label}
          icon={icon}
          iconSlot
          toolIcon={toolImage}
          environmentId={threadRef.environmentId}
        />
      ) : (
        <>
          <View layout={ICON_SLOT}>
            {toolImage ? (
              <ToolActivityIconView
                environmentId={threadRef.environmentId}
                icon={toolImage}
                fallback={icon}
                color={glyphColor}
              />
            ) : (
              <Icon name={icon} size={14} color={glyphColor} />
            )}
          </View>
          {commandNotice ? (
            <View layout={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
              <Text
                fontSize={14}
                color={tone ?? theme.muted}
                numberOfLines={1}
                layout={FLEX_SHRINK}
              >
                {commandNotice.label}
              </Text>
              <Text fontSize={14} color={tone ?? theme.muted} numberOfLines={1}>
                {commandNotice.suffix}
              </Text>
            </View>
          ) : answerPreview ? (
            <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text fontSize={14} color={theme.muted} numberOfLines={1} layout={FLEX_SHRINK}>
                {label}
              </Text>
              <Text
                fontSize={14}
                color={expanded ? theme.muted : theme.foreground}
                numberOfLines={1}
                layout={{ maxWidth: "50%" }}
              >
                {answerPreview}
              </Text>
            </View>
          ) : (
            <Text
              fontSize={14}
              color={tone ?? theme.muted}
              numberOfLines={expanded || notifiedThreadId !== undefined ? 0 : 1}
              layout={FLEX_ONE}
            >
              {label}
            </Text>
          )}
        </>
      )}
      {copied ? (
        <Text fontSize={10} fontWeight="medium" color={theme.online}>
          {m(msg("Copied"))}
        </Text>
      ) : mcpSignIn !== null ? (
        <Text
          fontSize={14}
          fontWeight="medium"
          color={
            mcpSignIn.signedIn
              ? theme.online
              : mcpSignIn.turnedOff
                ? theme.muted
                : theme.primaryText
          }
        >
          {mcpSignIn.signedIn
            ? m(msg("Signed in"))
            : mcpSignIn.turnedOff
              ? m(msg("Turned off"))
              : m(msg("Sign in"))}
        </Text>
      ) : null}
      {failed ? (
        <Icon name="xmark" size={11} color={colorWithAlpha(theme.danger, 0x66 / 255)} />
      ) : null}
      <View layout={CHEVRON_SLOT}>
        {canExpand ? <Chevron expanded={expanded} collapsed="down" size={11} /> : null}
      </View>
    </Pressable>
  );
  return (
    <View>
      {readTarget !== null && readTitle ? (
        // Beside the row, not inside it: a tap on the arrow must not also expand the row.
        <View layout={WORK_READ_OUTER}>
          {header}
          <ThreadReadLink target={readTarget.ref} />
        </View>
      ) : (
        header
      )}
      {!expanded ? null : row.fetchesDetail ? (
        <FetchedWorkRowDetail row={row} />
      ) : (
        <WorkRowDetail row={row} fetched={null} liveReasoningText={liveReasoningText} />
      )}
      {item.type === "run_interrupt_result" && item.runId !== null ? (
        <WorkspacePreparationRetry runId={item.runId} />
      ) : null}
    </View>
  );
});

function ProposedPlan(props: { readonly planId: string; readonly markdown: string }) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef, workspaceRoot, canQuote, onQuote } = useActions();
  const onCite = useCiteSelection(MessageId.make(props.planId));
  const canWrite = useAtomValue(
    projectEnvironment.writeFile.permissionAtom(threadRef.environmentId),
  );
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [lastPath, setLastPath] = useState("plan.md");
  const contents = `${props.markdown.trimEnd()}\n`;

  const save = async (entered: string) => {
    const relativePath = entered.trim();
    if (!canWrite || !workspaceRoot || inFlight.current) return;
    if (!relativePath) {
      alert(mNow(msg("Enter a workspace path")), "");
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setLastPath(relativePath);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.writeFile,
      {
        environmentId: threadRef.environmentId,
        input: { cwd: workspaceRoot, relativePath, contents },
      },
      { reportFailure: false },
    ).finally(() => {
      inFlight.current = false;
      setSaving(false);
    });
    if (result._tag === "Success") {
      alert(mNow(msg("Plan saved to workspace")), result.value.relativePath);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      alert(mNow(msg("Could not save plan")), errorDisplayMessage(error, mNow) ?? String(error));
    }
  };

  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
      <View
        layout={{ gap: 12, padding: 16, borderWidth: 1 }}
        style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text fontSize={16} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
            {proposedPlanTitle(props.markdown) ?? m(msg("Proposed plan"))}
          </Text>
          <CopyButton text={contents} size={30} title={m(msg("Copy plan"))} />
          {canQuote ? (
            <Pressable
              onPress={() =>
                openQuoteAssistantMessageSheet({
                  environmentId: threadRef.environmentId,
                  threadId: threadRef.threadId,
                  messageId: MessageId.make(props.planId),
                  markdown: stripDisplayedPlanMarkdown(props.markdown),
                  onCite: onQuote,
                })
              }
              accessibilityTitle={m(msg("Quote message"))}
              layout={COPY_LAYOUT_30}
            >
              <Icon name="text.bubble" size={13} color={theme.iconSubtle} />
            </Pressable>
          ) : null}
        </View>
        <MessageMarkdown
          threadRef={threadRef}
          workspaceRoot={workspaceRoot}
          onCite={onCite}
          text={stripDisplayedPlanMarkdown(props.markdown)}
          renderTemplate={renderArtifactTemplate}
        />
        <View layout={{ flexDirection: "row" }}>
          <Button
            label={saving ? m(msg("Saving...")) : m(msg("Save to workspace"))}
            tone="secondary"
            compact
            disabled={!canWrite || !workspaceRoot || saving}
            onPress={() => {
              void prompt({
                title: m(msg("Save plan to workspace")),
                initialValue: lastPath,
                confirmText: m(msg({ context: "verb, confirm button" })`Save`),
              }).then((entered) => {
                if (entered !== undefined) void save(entered);
              });
            }}
          />
        </View>
      </View>
    </View>
  );
}

function AgentMark(props: {
  item: Extract<OrchestrationV2ProjectedTurnItem["item"], { type: "subagent" }>;
}) {
  const { threadRef } = useActions();
  return (
    <SubagentProviderMark
      provider={useSubagentProvider(threadRef.environmentId, props.item)}
      size={16}
    />
  );
}

function Subagents({
  entry,
}: {
  readonly entry: Extract<ThreadFeedEntry, { type: "activity-group" }>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef, toggleGroup } = useActions();
  const openAgentThread = useOpenAgentThread();
  const toggle = entry.agentToggle;
  const agents = entry.activities.flatMap(({ projectedItem }) =>
    projectedItem.item.type === "subagent" ? [projectedItem.item] : [],
  );
  const reach = useLinkedThreadReach(threadRef.environmentId, agents);
  return (
    <View layout={ACTIVITY_GROUP_END}>
      {agents.map((agent) => {
        const target = subagentThreadTarget(
          agent,
          threadRef.environmentId,
          reach.ownConnection,
          reach.isLinked,
        );
        const presentation = resolveSubagentRowPresentation(agent, target !== null, m);
        return (
          <Pressable
            key={agent.id}
            onPress={() => {
              if (target) openAgentThread(target, presentation.title);
            }}
            layout={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            <View layout={{ minWidth: 20 }}>
              <AgentMark item={agent} />
            </View>
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="label"
              layout={{ flex: 1 }}
            >
              {presentation.title}
            </Text>
            <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="label">
              {presentation.statusLabel}
            </Text>
            <SubagentStatusDot tone={presentation.tone} />
          </Pressable>
        );
      })}
      {toggle ? (
        <Pressable
          onPress={() => toggleGroup(toggle.groupId)}
          layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 26 }}
        >
          <Text fontSize={14} color={theme.muted} iosRenderer="label">
            {toggle.expanded
              ? m(msg("Show less"))
              : m(
                  msg`${plural({ count: toggle.count }, { one: part`Show ${{ count: toggle.count }} more`, other: part`Show ${{ count: toggle.count }} more` })}`,
                )}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function ContextDivider(props: {
  readonly label: string;
  readonly failed: boolean;
  readonly active: boolean;
}) {
  const theme = useTheme();
  const color = props.failed ? theme.danger : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <View layout={{ flex: 1, height: 1 }} style={{ background: theme.separator }} />
      <Icon
        name={props.failed ? "exclamationmark.circle" : "arrow.down.right.and.arrow.up.left"}
        size={12}
        color={theme.iconSubtle}
      />
      <ContextDividerLabel label={props.label} color={color} active={props.active} />
      <View layout={{ flex: 1, height: 1 }} style={{ background: theme.separator }} />
    </View>
  );
}

const ActivityGroup = memo(function ActivityGroup(props: {
  readonly row: TimelineRow;
  readonly entry: Extract<ThreadFeedEntry, { type: "activity-group" }>;
}) {
  const { entry } = props;
  const m = useMessages();
  const { threadRef } = useActions();
  const first = entry.activities[0];
  if (first === undefined) return null;
  const expanded = new Set(props.row.expandedRowIds);
  const item = first.projectedItem.item;
  if (isContextHandoffActivityGroup(entry)) {
    return (
      <ThreadHandoffRow
        environmentId={threadRef.environmentId}
        projectedItem={first.projectedItem}
      />
    );
  }
  if (isAgentRequestActivityGroup(entry)) {
    return (
      <AgentRequestCard
        environmentId={threadRef.environmentId}
        projectedItem={first.projectedItem}
      />
    );
  }
  if (item.type === "proposed_plan")
    return <ProposedPlan planId={item.id} markdown={item.markdown} />;
  if (item.type === "subagent") {
    return <Subagents entry={entry} />;
  }
  if (isContextCompactionActivityGroup(entry)) {
    const failure =
      item.type === "compaction" && item.status === "failed" ? item.summary?.trim() : undefined;
    return (
      <ContextDivider
        label={
          failure
            ? `${first.summary} · ${failure}`
            : props.row.compactionActive
              ? m(msg("Compacting context"))
              : first.summary
        }
        failed={item.status === "failed"}
        active={props.row.compactionActive}
      />
    );
  }
  return (
    <View layout={entry.continuesWorkLog ? ACTIVITY_GROUP_CONT : ACTIVITY_GROUP_END}>
      {entry.activities.map((activity) => (
        <WorkRow key={activity.id} row={activity} expanded={expanded.has(activity.id)} />
      ))}
    </View>
  );
});

const SYNC_DIMMED_STYLE = { opacity: 0.76 } as const;
const UNDIMMED_STYLE = { opacity: 1 } as const;

/** One timeline cell, as apps/mobile's renderFeedEntry draws each entry kind. */
export const TimelineEntry = memo(function TimelineEntry(props: { readonly row: TimelineRow }) {
  // Always wrapped, so a sync that starts or ends does not rebuild the cell.
  return (
    <View style={props.row.dimmed ? SYNC_DIMMED_STYLE : UNDIMMED_STYLE}>
      <TimelineEntryContent row={props.row} />
    </View>
  );
});

function TimelineEntryContent(props: { readonly row: TimelineRow }) {
  const { entry } = props.row;
  switch (entry.type) {
    case "message":
      if (entry.message.role !== "user") {
        return <AssistantMessage entry={entry} showMeta={props.row.showAssistantMeta} />;
      }
      if (isAutomationMessage(entry.message)) {
        return (
          <AutomationMessage
            entry={entry}
            expanded={props.row.expandedRowIds.includes(automationRowId(entry.message.id))}
            continuesSteer={props.row.continuesSteer === true}
          />
        );
      }
      return (
        <UserMessage
          entry={entry}
          continuesSteer={props.row.continuesSteer === true}
          waiting={props.row.waiting === true}
          editable={props.row.editable === true}
        />
      );
    case "run-fold":
      return (
        <RunFold
          entry={entry}
          foldLoadFailed={props.row.foldLoadFailed}
          worktreeSetupFold={props.row.worktreeSetupFold}
        />
      );
    case "thinking":
      return <ThinkingRow entry={entry} />;
    case "work-toggle":
      return <WorkToggle entry={entry} />;
    case "activity-group":
      return <ActivityGroup row={props.row} entry={entry} />;
    case "sent-message":
      return <SentMessageEntry itemId={entry.itemId} text={entry.text} />;
    case "viewed-images":
      return <ViewedImagesEntry images={entry.images} />;
    case "html-render":
      return <HtmlRenderEntry entry={entry} />;
    case "recording-proof":
      return <RecordingProofEntry entry={entry} />;
    case "home-widget":
      return <HomeWidgetEntry widgetId={entry.widgetId} />;
    case "mcp-app":
      return <McpAppEntry entry={entry} />;
  }
}

function SentMessageEntry(props: { readonly itemId: string; readonly text: string }) {
  const theme = useTheme();
  const { threadRef, workspaceRoot, canQuote, onQuote, renderTemplate } = useActions();
  const m = useMessages();
  const onCite = useCiteSelection(MessageId.make(props.itemId));
  const hasText = props.text.trim().length > 0;
  return (
    <View layout={SENT_MESSAGE_OUTER}>
      <MessageMarkdown
        threadRef={threadRef}
        workspaceRoot={workspaceRoot}
        onCite={onCite}
        text={props.text}
        renderTemplate={renderTemplate}
      />
      {hasText ? (
        <View layout={ASSISTANT_META_LAYOUT}>
          <CopyButton text={props.text} size={30} />
          {canQuote ? (
            <Pressable
              onPress={() =>
                openQuoteAssistantMessageSheet({
                  environmentId: threadRef.environmentId,
                  threadId: threadRef.threadId,
                  messageId: MessageId.make(props.itemId),
                  markdown: props.text,
                  onCite: onQuote,
                })
              }
              accessibilityTitle={m(msg("Quote message"))}
              layout={COPY_LAYOUT_30}
            >
              <Icon name="text.bubble" size={13} color={theme.iconSubtle} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ViewedImagesEntry(props: {
  readonly images: Extract<ThreadFeedEntry, { type: "viewed-images" }>["images"];
}) {
  const { threadRef } = useActions();
  return <ViewedImages threadRef={threadRef} images={props.images} />;
}

function HtmlRenderEntry(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "html-render" }>;
}) {
  const { threadRef, canQuoteBase, canQuote } = useActions();
  return (
    <TimelineHtmlRender
      canQuote={canQuote}
      citeItemId={canQuoteBase ? props.entry.itemId : undefined}
      key={props.entry.render.attachmentId}
      environmentId={threadRef.environmentId}
      threadId={threadRef.threadId}
      render={props.entry.render}
    />
  );
}

function RecordingProofEntry(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "recording-proof" }>;
}) {
  const { threadRef } = useActions();
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const embedWidth = useTimelineEmbedWidth();
  const proof: RecordingProofReference = props.entry.recordingProof;
  const title =
    proof.title ??
    (proof.surface === "computer"
      ? m(msg`Computer recording`)
      : proof.surface === "device"
        ? m(msg`Device recording`)
        : m(msg`Browser recording`));
  const { passedCount, failedCount } = summarizeRecordingProofCheckpoints(proof.checkpoints);
  const durationLabel =
    proof.durationMs !== undefined && proof.durationMs > 0
      ? formatRecordingProofDuration(proof.durationMs / 1000)
      : null;
  const statusText =
    failedCount > 0
      ? m(msg`${{ failedCount }} failed`)
      : passedCount > 0
        ? m(msg`${{ passedCount }} passed`)
        : null;
  const meta = [statusText, durationLabel].filter(Boolean).join(" · ");
  const attachment = {
    type: "file" as const,
    id: proof.attachmentId,
    name: recordingProofFileName(proof.title, proof.mimeType),
    mimeType: proof.mimeType,
    sizeBytes: proof.sizeBytes ?? 0,
  };

  return (
    <View
      layout={{
        marginBottom: 6,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderWidth: 1,
        gap: 8,
      }}
      style={{
        cornerRadius: 12,
        borderColor: theme.border,
        background: theme.subtle,
      }}
    >
      <Pressable onPress={() => setExpanded((current) => !current)}>
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text fontSize={13} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
            {title}
          </Text>
          {meta ? (
            <Text fontSize={11} color={failedCount > 0 ? theme.danger : theme.muted}>
              {meta}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {expanded ? (
        <View layout={{ gap: 6 }}>
          <AttachmentFileCard
            threadRef={threadRef}
            attachment={attachment}
            maxWidth={Math.max(120, embedWidth - 24)}
          />
          {proof.checkpoints.map((cp) => (
            <View key={`${cp.offsetMs}:${cp.title}`} layout={{ gap: 2 }}>
              <View
                layout={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text
                  fontSize={12}
                  color={cp.status === "failed" ? theme.danger : theme.foreground}
                  numberOfLines={1}
                >
                  {`${cp.status === "failed" ? "✕" : "✓"} ${cp.title}`}
                </Text>
                <Text fontSize={11} color={theme.muted}>
                  {formatRecordingProofDuration(cp.offsetMs / 1000)}
                </Text>
              </View>
              {cp.status === "failed" && cp.detail ? (
                <Text fontSize={11} color={theme.danger}>
                  {cp.detail}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function HomeWidgetEntry(props: { readonly widgetId: string }) {
  const { threadRef } = useActions();
  return <HomeWidgetCard environmentId={threadRef.environmentId} widgetId={props.widgetId} />;
}

function McpAppEntry(props: { readonly entry: Extract<ThreadFeedEntry, { type: "mcp-app" }> }) {
  const { threadRef } = useActions();
  const { entry } = props;
  return (
    <TimelineMcpApp
      key={entry.app.attachmentId}
      environmentId={threadRef.environmentId}
      threadId={entry.sourceThreadId}
      conversationThreadId={threadRef.threadId}
      itemId={entry.itemId}
      revision={entry.revision}
      app={entry.app}
    />
  );
}

/** What a captain is doing, or that it stopped without an answer: its own work stays hidden. */
export function CaptainStatusRow(props: {
  readonly kind: CaptainStatus["kind"];
  readonly needsYou: boolean;
  readonly text: string;
}) {
  const theme = useTheme();
  const { openAgents } = useActions();
  return (
    <Pressable
      onPress={openAgents}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 4,
        paddingBottom: 12,
      }}
    >
      <Icon
        name={
          props.kind === "unanswered"
            ? "exclamationmark.circle"
            : props.needsYou
              ? "questionmark.circle"
              : "circle.dashed"
        }
        size={13}
        color={props.needsYou ? theme.warningForeground : theme.iconSubtle}
      />
      <Text fontSize={12} fontWeight="medium" color={theme.muted} numberOfLines={1}>
        {props.text}
      </Text>
    </Pressable>
  );
}

/** Pending guest message row rendered at the bottom of the feed with attachments. */
export function PendingGuestMessageRow(props: {
  readonly guestName: string;
  readonly message: ThreadGuestMessage;
}) {
  const { threadRef } = useActions();
  // Inside the pending bubble's 14 pt padding and 1 pt border.
  const mediaWidth = Math.max(0, useTimelineEmbedWidth() - 40 - 30);
  return (
    <ThreadGuestPendingMessage
      threadRef={threadRef}
      guestName={props.guestName}
      message={props.message}
      renderAttachments={(attachments) => {
        if (attachments.length === 0) return null;
        const media = attachments.filter(isMediaAttachment);
        return (
          <View layout={{ gap: 6, alignItems: "flex-end" }}>
            {media.length > 0 ? (
              <UserMessageMedia threadRef={threadRef} attachments={media} maxWidth={mediaWidth} />
            ) : null}
            {attachments
              .filter((attachment) => !isMediaAttachment(attachment))
              .map((attachment) => (
                <AttachmentFileCard
                  key={attachment.id}
                  threadRef={threadRef}
                  attachment={attachment}
                  maxWidth={mediaWidth}
                />
              ))}
          </View>
        );
      }}
    />
  );
}

/** apps/mobile's ThreadFeedLoadEarlierControl. */
export function LoadEarlier(props: {
  readonly loading: boolean;
  readonly error: string | null;
  readonly hasMore: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { loadEarlier } = useActions();
  return (
    <View layout={{ alignItems: "center", gap: 6, paddingTop: 8, paddingBottom: 12 }}>
      {props.hasMore ? (
        <View>
          <Button
            label={
              props.loading ? m(msg("Loading earlier activity…")) : m(msg("Load earlier activity"))
            }
            icon="chevron.up"
            disabled={props.loading}
            onPress={loadEarlier}
          />
        </View>
      ) : null}
      {props.error === null ? null : (
        <Text fontSize={12} color={theme.iconSubtle} textAlign="center">
          {props.error}
        </Text>
      )}
    </View>
  );
}
