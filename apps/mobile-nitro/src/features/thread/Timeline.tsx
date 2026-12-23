import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  formatSubagentEffort,
  notificationChildThreadId,
} from "@t3tools/client-runtime/state/thread-execution";
import { describeWake, wakeText } from "@t3tools/client-runtime/work-log/wake";
import {
  type SubagentThreadTarget,
  subagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  IDLE_COMPACTING_LABELS,
  resolveUserMessageFileCards,
  resolveUserMessagePresentation,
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
  isContextCompactionActivityGroup,
  type ThreadFeedActivity,
  type ThreadFeedEntry,
  type ThreadFeedWorkingWarning,
  type WorkRowCopyRequest,
  workEntryRowLabel,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  resolveWorkEntryToolPresentation,
  type ToolGroupSummaryKind,
  toolGroupAction,
} from "@t3tools/client-runtime/work-log/presentation";
import {
  type AssistantCitation,
  type EnvironmentId,
  idleCompactionOf,
  isCompactionCommandMessage,
  isThreadMoveMessage,
  MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2ProjectedTurnItem,
  type RunId,
  type ScopedThreadRef,
  type ThreadGuestMessage,
} from "@t3tools/contracts";
import {
  assistantCitationLabel,
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { formatModelSlugName } from "@t3tools/shared/model";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import { T3UIKit } from "app-t3uikit";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { createContext, memo, useContext, useEffect, useRef, useState } from "react";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";
import type { View as NativeView } from "nitro-ui-renderer/hybrids";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SurfaceFrame } from "../../ui/SurfaceFrame.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { Shimmer } from "../../ui/Shimmer.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { alert, prompt } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { AgentRequestCard, isAgentRequestActivityGroup } from "./AgentRequestCards.tsx";
import {
  openAssistantCitationSheet,
  openQuoteAssistantMessageSheet,
} from "./AssistantCitationSheet.tsx";
import { ForkButton } from "./ForkButton.tsx";
import { GuestBubbleTint, GuestMessageName } from "./guestMessageStyle.tsx";
import { MessageMarkdown, useThreadLinkPress } from "./MessageMarkdown.tsx";
import { useLinkedThreadReach } from "./ThreadAgentsScreen.tsx";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";
import { userMessageMarkdown } from "./userMessageText.ts";
import { TimelineHtmlRender } from "./HtmlRender.tsx";
import { TimelineMcpApp } from "./McpApp.tsx";
import { useMcpSignIn } from "./McpSignInSheet.tsx";
import { ThreadGuestPendingMessage } from "./ThreadGuestShareBar.tsx";
import {
  ThreadContextDivider,
  UserMessageSwitchNote,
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
import { useTimelineEmbedWidth } from "./embedWidth.ts";
import { type WorktreeSetupCardProps, WorktreeSetupFoldChip } from "./WorktreeSetupCard.tsx";

/** What a row needs from the screen besides its own entry: toggles, copy and history. */
export interface TimelineActions {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly canQuote: boolean;
  readonly onQuote: (citation: AssistantCitation) => void;
  readonly copyWorkRow: (
    request: Omit<WorkRowCopyRequest, "fetchTurnItem">,
    onCopied?: (rowId: string) => void,
  ) => void;
  readonly toggleRow: (rowId: string, groupId?: string) => void;
  readonly toggleGroup: (groupId: string) => void;
  readonly toggleFold: (runId: RunId, deferredWorkItemIds?: ReadonlyArray<string>) => void;
  readonly loadEarlier: () => void;
}

export const TimelineContext = createContext<TimelineActions | null>(null);

function useActions(): TimelineActions {
  const actions = useContext(TimelineContext);
  if (actions === null) throw new Error("Timeline rows render inside TimelineContext");
  return actions;
}

/** One feed entry as a list cell, with the screen state that changes how it draws. */
export interface TimelineRow {
  readonly entry: ThreadFeedEntry;
  /** Expanded work rows among this entry's activities, joined, so a toggle redraws the cell. */
  readonly expandedRowIds: ReadonlyArray<string>;
  readonly showAssistantMeta: boolean;
  readonly compactionActive: boolean;
  readonly foldLoadFailed?: boolean;
  readonly worktreeSetupFold?: WorktreeSetupCardProps | null;
  /** The cached entry can be out of date while the thread checks in. */
  readonly dimmed?: boolean;
}

// toLocaleString builds a new ICU formatter per call, which is slow on Hermes.
let shortDateTime: Intl.DateTimeFormat | undefined;
function shortDateTimeFormat(): Intl.DateTimeFormat {
  shortDateTime ??= new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return shortDateTime;
}

/** apps/mobile's message timestamp: time for today, with the day and month before that. */
export function formatMessageTime(iso: string): string {
  return formatMessageTimestamp(iso);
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
const FLEX_SHRINK = { flexShrink: 1 } as const;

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
const USER_ATTRIBUTION_LAYOUT = { marginRight: 4 } as const;
const USER_BUBBLE_LAYOUT = {
  gap: 8,
  paddingLeft: 14,
  paddingRight: 14,
  paddingTop: 10,
  paddingBottom: 10,
} as const;
const USER_META_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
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
const SENT_MESSAGE_OUTER = { paddingLeft: 16, paddingRight: 16, paddingBottom: 4 } as const;

interface TimelineThemeStyles {
  readonly divider: { readonly background: string };
  readonly skeletonIcon: { readonly background: string; readonly cornerRadius: 4 };
  readonly skeletonBar: { readonly background: string; readonly cornerRadius: 5 };
}
const timelineThemeStyles = new WeakMap<Theme, TimelineThemeStyles>();
function getTimelineThemeStyles(theme: Theme): TimelineThemeStyles {
  let cached = timelineThemeStyles.get(theme);
  if (cached === undefined) {
    cached = {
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
}) {
  const theme = useTheme();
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
      layout={layout}
    >
      <Icon name={copied ? "checkmark" : "doc.on.doc"} size={13} color={theme.iconSubtle} />
    </Pressable>
  );
});

/** Attachments the message's text references as inline chips, which apps/mobile leaves out of its bubble. */
function inlineReferencedAttachmentIds(message: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}): ReadonlySet<string> {
  const records = message.context?.records ?? [];
  if (records.length === 0) return EMPTY_IDS;
  const referenced = new Set(
    collectComposerContextReferences(message.text).map((reference) => reference.contextId),
  );
  return new Set(
    records.flatMap((record) =>
      "attachmentId" in record && referenced.has(record.contextId) ? [record.attachmentId] : [],
    ),
  );
}
const EMPTY_IDS: ReadonlySet<string> = new Set();

const UserMessage = memo(function UserMessage(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "message" }>;
  readonly compactionActive?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef } = useActions();
  const { message } = props.entry;
  // The column right of USER_OUTER_LAYOUT's 56 pt inset.
  const mediaWidth = Math.max(0, useTimelineEmbedWidth() - 40);
  const bubbleViews = useState(() => new Map<string, NativeView>())[0];
  if (isThreadMoveMessage(message)) {
    return (
      <ThreadMovedDivider
        fromEnvironmentId={message.linkedSender?.environmentId}
        toEnvironmentId={threadRef.environmentId}
      />
    );
  }
  if (isCompactionCommandMessage(message)) {
    const active = props.compactionActive === true && !message.compactionStopped;
    const reason = idleCompactionOf(message);
    return (
      <ThreadContextDivider
        label={
          active
            ? reason === undefined
              ? m(msg("Compacting context"))
              : m(IDLE_COMPACTING_LABELS[reason])
            : message.compactionStopped
              ? m(msg("Context compaction stopped"))
              : m(msg("Context compaction"))
        }
        icon="arrow.down.right.and.arrow.up.left"
        active={active}
      />
    );
  }
  const item = message.projectedItem?.item;
  const switchSource =
    props.entry.switchHandoff?.item ??
    (item?.type === "user_message" ? item.modelSwitch : undefined);
  const presentation = resolveUserMessagePresentation(message);
  const citations = collectAssistantCitations(presentation.text);
  // Context chips, such as review comments, read as their labels.
  const withoutRefs = replaceComposerContextReferences(
    presentation.text,
    (reference) => reference.label || reference.kind,
  );
  const shown = citations.length > 0 ? assistantCitationsToPlainText(withoutRefs) : withoutRefs;
  const text = shown.trim();
  // Null for text that markdown would draw the same, which keeps its plain text node.
  const markdown = text.length > 0 ? userMessageMarkdown(presentation.text, shown) : null;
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
  const bubbleImages = bubbleAttachments.filter(isImageAttachment);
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
        (text.length > 0 || bubbleAttachments.length > 0 || citations.length > 0) ? (
          <SurfaceFrame
            tokens={theme.surfaceTokens.bubble}
            cornerRadius={20}
            contentLayout={USER_BUBBLE_LAYOUT}
          >
            {presentation.attribution === "guest" ? <GuestBubbleTint /> : null}
            {citations.length > 0 ? (
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {citations.map((match) => (
                  <Pressable
                    key={`${match.start}:${match.end}`}
                    onPress={() => openAssistantCitationSheet({ citation: match.citation })}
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
                      background: `${theme.userBubbleForeground}20`,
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
                    >
                      {assistantCitationLabel(match.citation)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            {bubbleAttachments.map((attachment) =>
              isImageAttachment(attachment) ? (
                <AttachmentImage
                  key={attachment.id}
                  threadRef={threadRef}
                  attachment={attachment}
                  gallery={bubbleImages}
                  views={bubbleViews}
                  size={
                    inlineAttachmentIds.size > 0
                      ? { width: 96, height: 96 }
                      : { width: mediaWidth - 28, height: Math.round((mediaWidth - 28) / 1.3) }
                  }
                  cornerRadius={14}
                  background={`${theme.userBubbleForeground}26`}
                />
              ) : (
                <AttachmentFileCard
                  key={attachment.id}
                  threadRef={threadRef}
                  attachment={attachment}
                  maxWidth={mediaWidth - 28}
                />
              ),
            )}
            {markdown !== null ? (
              <MessageMarkdown threadRef={threadRef} text={markdown} variant="userBubble" />
            ) : text.length > 0 ? (
              <Text fontSize={16} lineHeight={22} color={theme.userBubbleForeground}>
                {shown}
              </Text>
            ) : null}
          </SurfaceFrame>
        ) : null}
        {switchSource ? (
          <UserMessageSwitchNote
            environmentId={threadRef.environmentId}
            sourceThreadId={message.sourceThreadId}
            source={switchSource}
          />
        ) : null}
        <View layout={USER_META_LAYOUT}>
          <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
            {formatMessageTime(message.createdAt)}
          </Text>
          {text.length > 0 ? <CopyButton text={shown} /> : null}
        </View>
      </View>
    </View>
  );
});

const noStreamingText = Atom.make<string | null>(null);

const AssistantMessage = memo(function AssistantMessage(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "message" }>;
  readonly showMeta: boolean;
}) {
  const theme = useTheme();
  const { threadRef, canQuote, onQuote } = useActions();
  const { message } = props.entry;
  const embedWidth = useTimelineEmbedWidth();
  const views = useState(() => new Map<string, NativeView>())[0];
  const itemId = message.projectedItem?.item.id;
  const liveText = useAtomValue(
    message.streaming && itemId !== undefined
      ? environmentThreadDetails.assistantMessageTextAtom(threadRef, itemId)
      : noStreamingText,
  );
  const text = liveText ?? message.text;
  const attachments = message.attachments ?? [];
  const hasText = text.trim().length > 0;
  if (!hasText && attachments.length === 0) return null;
  return (
    <View layout={props.showMeta ? ASSISTANT_OUTER_META : ASSISTANT_OUTER_COMPACT}>
      {hasText ? (
        <MessageMarkdown threadRef={threadRef} text={text} streaming={message.streaming} />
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
          <CopyButton text={message.text} size={30} />
          {canQuote && hasText ? (
            <Pressable
              onPress={() =>
                openQuoteAssistantMessageSheet({
                  environmentId: threadRef.environmentId,
                  threadId: threadRef.threadId,
                  messageId: message.id,
                  markdown: message.text,
                  onCite: onQuote,
                })
              }
              layout={COPY_LAYOUT_30}
            >
              <Icon name="text.bubble" size={13} color={theme.iconSubtle} />
            </Pressable>
          ) : null}
          {message.projectedItem ? (
            <ForkButton threadRef={threadRef} projectedItem={message.projectedItem} />
          ) : null}
          <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
            {formatMessageTime(message.updatedAt)}
          </Text>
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

const workingWarningsAtom = Atom.make<{
  readonly session: number;
  readonly warnings: ReadonlyArray<ThreadFeedWorkingWarning>;
} | null>(null).pipe(Atom.keepAlive);
let workingWarningsSheet: ViewController | undefined;
let workingWarningsNative: T3UIKit | undefined;
let workingWarningsSessions = 0;

function openWorkingWarningsSheet(warnings: ReadonlyArray<ThreadFeedWorkingWarning>) {
  const session = ++workingWarningsSessions;
  appAtomRegistry.set(workingWarningsAtom, { session, warnings });
  if (workingWarningsSheet === undefined) {
    workingWarningsSheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <WorkingWarningsSheetHost />
      </RegistryContext.Provider>,
      workingWarningsSheet,
    );
  }
  const title =
    warnings.length === 1
      ? mNow(msg({ context: "heading of working warnings sheet" })`Warning`)
      : mNow(msg({ context: "heading of working warnings sheet" })`Warnings`);
  (workingWarningsNative ??= new T3UIKit()).presentSheet(
    workingWarningsSheet,
    title,
    "",
    () => {},
    () => {
      if (appAtomRegistry.get(workingWarningsAtom)?.session === session) {
        appAtomRegistry.set(workingWarningsAtom, null);
      }
    },
  );
}

function WorkingWarningsSheetHost() {
  const state = useAtomValue(workingWarningsAtom);
  const theme = useTheme();
  if (state === null) return null;
  return (
    <ScrollPage
      gap={0}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {state.warnings.map((warning, index) => (
        <View key={warning.id}>
          {index > 0 ? (
            <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
          ) : null}
          <View
            layout={{
              flexDirection: "row",
              alignItems: "flex-start",
              gap: 10,
              paddingTop: 10,
              paddingBottom: 10,
            }}
          >
            <View layout={{ paddingTop: 2 }}>
              <Icon name="exclamationmark.circle" size={14} color={theme.warningForeground} />
            </View>
            <View layout={{ flex: 1, gap: 2 }}>
              {warning.title ? (
                <Text fontSize={14} fontWeight="medium" color={theme.warningForeground}>
                  {warning.title}
                </Text>
              ) : null}
              <Text fontSize={14} lineHeight={20} color={theme.foreground}>
                {warning.message}
              </Text>
            </View>
            {warning.repeatCount !== undefined && warning.repeatCount > 1 ? (
              <Text fontSize={11} color={theme.muted}>
                {`×${warning.repeatCount}`}
              </Text>
            ) : null}
          </View>
        </View>
      ))}
    </ScrollPage>
  );
}

function WorkingFoldWarningsChip(props: {
  readonly warnings: ReadonlyArray<ThreadFeedWorkingWarning>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const first = props.warnings[0];
  if (!first) return null;
  const label =
    props.warnings.length === 1
      ? (first.title ??
        (first.repeatCount !== undefined && first.repeatCount > 1
          ? m(msg`Warning ×${{ count: first.repeatCount }}`)
          : m(msg("Warning"))))
      : m(
          msg`${plural(
            { count: props.warnings.length },
            {
              one: part`${{ count: props.warnings.length }} warning`,
              other: part`${{ count: props.warnings.length }} warnings`,
            },
          )}`,
        );
  return (
    <Pressable
      onPress={() => openWorkingWarningsSheet(props.warnings)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        marginLeft: 8,
        paddingLeft: 8,
        paddingRight: 8,
        paddingTop: 4,
        paddingBottom: 4,
        borderWidth: 1,
        flexShrink: 1,
      }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: 999,
      }}
    >
      <Icon name="exclamationmark.circle" size={12} color={theme.warningForeground} />
      <Text
        fontSize={11}
        color={theme.warningForeground}
        numberOfLines={1}
        iosRenderer="label"
        layout={FLEX_SHRINK}
      >
        {label}
      </Text>
    </Pressable>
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
  const { toggleFold } = useActions();
  const { entry } = props;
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
        msg`Working for ${{ duration: formatDuration(Math.max(0, nowMs - Date.parse(workingSince)), m) }}`,
      )
    : error === null
      ? entry.label
      : `${entry.label} · ${error}`;
  return (
    <View layout={RUN_FOLD_OUTER}>
      <View layout={RUN_FOLD_ROW}>
        <Pressable
          onPress={() => {
            if (!working) toggleFold(entry.runId, entry.deferredWorkItemIds);
          }}
          layout={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}
        >
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={FLEX_SHRINK}
          >
            {label}
          </Text>
          {working ? null : <Chevron expanded={entry.expanded} collapsed="right" size={13} />}
        </Pressable>
        <View layout={FLEX_ONE} />
        {entry.warnings && entry.warnings.length > 0 ? (
          <WorkingFoldWarningsChip warnings={entry.warnings} />
        ) : null}
        {props.worktreeSetupFold ? <WorktreeSetupFoldChip {...props.worktreeSetupFold} /> : null}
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
}) {
  const theme = useTheme();
  const copy = (highlighted: boolean) => (
    <View layout={SHIMMER_CONTENT}>
      {props.iconSlot ? (
        <View layout={ICON_SLOT}>
          <Icon
            name={props.icon}
            size={14}
            color={highlighted ? theme.foreground : theme.iconSubtle}
          />
        </View>
      ) : (
        <Icon
          name={props.icon}
          size={14}
          color={highlighted ? theme.foreground : theme.iconSubtle}
        />
      )}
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
  return (
    <View layout={SHIMMER_SLOT}>
      <Shimmer active={props.active} base={copy(false)} highlight={copy(true)} />
    </View>
  );
}

function ThinkingRow(props: { readonly entry: Extract<ThreadFeedEntry, { type: "thinking" }> }) {
  const m = useMessages();
  const label = props.entry.providerStartingLabel ?? props.entry.label ?? m(msg("Thinking"));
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
      <ShimmerWorkContent active label={label} icon="brain" />
    </View>
  );
}

const WorkToggle = memo(function WorkToggle(props: {
  readonly entry: Extract<ThreadFeedEntry, { type: "work-toggle" }>;
}) {
  const theme = useTheme();
  const { toggleGroup } = useActions();
  const { entry } = props;
  const icon = entry.toolSurface
    ? (ACTIVITY_SYMBOL[entry.toolSurface as ThreadFeedActivity["icon"]] ??
      summarySymbol(entry.summaryKind))
    : summarySymbol(entry.summaryKind);
  return (
    <View layout={WORK_TOGGLE_OUTER}>
      {entry.thought ? (
        <Pressable onPress={() => toggleGroup(entry.groupId)} layout={WORK_TOGGLE_THOUGHT}>
          <View layout={ICON_SLOT_TOP}>
            <Icon name="brain" size={14} color={theme.iconSubtle} />
          </View>
          <Text fontSize={14} color={theme.muted} numberOfLines={4} layout={FLEX_ONE}>
            {entry.thought}
          </Text>
        </Pressable>
      ) : null}
      <Pressable onPress={() => toggleGroup(entry.groupId)} layout={WORK_TOGGLE_ROW}>
        <ShimmerWorkContent
          active={entry.shimmer}
          label={entry.summary}
          icon={entry.summaryToolIcon ? SUMMARY_TOOL_SYMBOL[entry.summaryToolIcon] : icon}
          iconSlot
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

function DetailText(props: {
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
}) {
  const { row } = props;
  const m = useMessages();
  const { threadRef } = useActions();
  const fetched = props.fetched ?? AsyncResult.initial();
  const fetchedItem =
    AsyncResult.isSuccess(fetched) && fetched.value !== null ? (fetched.value.item ?? null) : null;
  const reasoning = row.projectedItem.item.type === "reasoning" ? row.projectedItem.item : null;
  if (reasoning) {
    const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
    const text = fetchedReasoning !== null ? fetchedReasoning.text : reasoning.text;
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
        {text ? <MessageMarkdown threadRef={threadRef} text={text} /> : null}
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
    !call && !row.workEntry.questionAnswer && !(shown.type === "notification" && row.fetchesDetail)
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
        ...(call.args ?? []).map(({ key, text }) =>
          isJsonToolText(text) ? `${key}\n${text}` : `${key} ${text}`,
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
      {exitCode === null ? null : <DetailText text={`exit ${exitCode}`} tone="danger" />}
    </View>
  );
}

function ErrorRow(props: { readonly row: ThreadFeedActivity }) {
  const theme = useTheme();
  const m = useMessages();
  const { copyWorkRow } = useActions();
  const item = props.row.projectedItem.item;
  if (item.type !== "error") return null;
  const warning = item.failure.class === "usage_limit";
  const resetAt = item.failure.resetAt;
  const resetTime = resetAt
    ? `${shortDateTimeFormat().format(new Date(resetAt))} (${shortDateTimeFormat().resolvedOptions().timeZone})`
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
          {shortDateTimeFormat().format(new Date(props.row.createdAt))}
        </Text>
      </View>
      {warning ? null : (
        <Text fontSize={14} color={theme.foreground} layout={{ marginLeft: 26 }}>
          {item.failure.message}
        </Text>
      )}
    </Pressable>
  );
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
  const { threadRef } = useActions();
  const openLink = useThreadLinkPress(threadRef);
  return (
    <Pressable
      onPress={() => openLink(hostedThreadLink(props.target))}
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
  const mcpSignIn = useMcpSignIn(threadRef.environmentId, item);
  const openAgentThread = useOpenAgentThread();
  if (item.type === "error" && item.status === "failed") return <ErrorRow row={row} />;
  const tool = resolveWorkEntryToolPresentation(row.workEntry);
  // apps/mobile's thread-read row: named after the thread it read, with an arrow that opens it.
  const readTarget = threadReadTarget(item, threadRef.environmentId);
  const readTitle =
    readTarget === null
      ? null
      : appAtomRegistry
          .get(environmentThreadShells.threadShellAtom(readTarget.ref))
          ?.title.trim() || readTarget.title;
  // A finished agent's notice opens that agent's thread instead of expanding.
  const notifiedThreadId =
    item.type === "notification" ? notificationChildThreadId(item.source) : undefined;
  const label =
    readTitle ||
    (row.groupStandIn?.label ??
      (item.type === "notification"
        ? wakeText(describeWake(item, m), m)
        : workEntryRowLabel(row.workEntry, expanded, m)));
  const isSystemWarning = item.type === "system_notice" && row.icon === "warning";
  const usageLimit =
    item.type === "error" && item.failure.class === "usage_limit" && item.status !== "completed";
  const destructive =
    item.type !== "system_notice" &&
    !usageLimit &&
    (row.icon === "alert" || row.icon === "warning");
  const failed = row.status === "failure";
  const toolIcon = tool?.icon;
  const icon =
    item.type === "reasoning"
      ? "brain"
      : isSystemWarning
        ? "exclamationmark.circle"
        : (toolIcon ?? ACTIVITY_SYMBOL[row.icon]);
  const tone = usageLimit ? theme.warningForeground : destructive ? theme.danger : undefined;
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
      {row.live && !expanded && !isSystemWarning ? (
        <ShimmerWorkContent active label={label} icon={icon} iconSlot />
      ) : (
        <>
          {" "}
          <View layout={ICON_SLOT}>
            <Icon
              name={icon}
              size={14}
              color={
                tone ??
                (isSystemWarning
                  ? theme.warningForeground
                  : failed
                    ? `${theme.danger}66`
                    : theme.iconSubtle)
              }
            />
          </View>
          <Text
            fontSize={14}
            color={tone ?? (row.live && !expanded ? theme.working : theme.secondary)}
            numberOfLines={expanded ? 0 : 1}
            layout={FLEX_ONE}
          >
            {label}
          </Text>
        </>
      )}
      {row.repeatCount !== undefined && row.repeatCount > 1 ? (
        <Text fontSize={11} color={theme.muted}>
          {`×${row.repeatCount}`}
        </Text>
      ) : null}
      {copied ? (
        <Text fontSize={10} fontWeight="medium" color={theme.online}>
          {m(msg("Copied"))}
        </Text>
      ) : mcpSignIn !== null ? (
        <Text
          fontSize={14}
          fontWeight="medium"
          color={
            mcpSignIn.signedIn ? theme.online : mcpSignIn.turnedOff ? theme.muted : theme.primary
          }
        >
          {mcpSignIn.signedIn
            ? m(msg("Signed in"))
            : mcpSignIn.turnedOff
              ? m(msg("Turned off"))
              : m(msg("Sign in"))}
        </Text>
      ) : null}
      {failed ? <Icon name="xmark" size={11} color={`${theme.danger}66`} /> : null}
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
        <WorkRowDetail row={row} fetched={null} />
      )}
    </View>
  );
});

function ProposedPlan(props: { readonly planId: string; readonly markdown: string }) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef, workspaceRoot, canQuote, onQuote } = useActions();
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
      <SurfaceFrame
        tokens={theme.surfaceTokens.panel}
        cornerRadius={20}
        contentLayout={{ gap: 12, padding: 16 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text fontSize={16} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
            {proposedPlanTitle(props.markdown) ?? m(msg("Proposed plan"))}
          </Text>
          <CopyButton text={contents} size={30} />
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
              layout={COPY_LAYOUT_30}
            >
              <Icon name="text.bubble" size={13} color={theme.iconSubtle} />
            </Pressable>
          ) : null}
        </View>
        <MessageMarkdown threadRef={threadRef} text={stripDisplayedPlanMarkdown(props.markdown)} />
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
      </SurfaceFrame>
    </View>
  );
}

function SubagentElapsedLabel(props: {
  readonly status: Extract<
    OrchestrationV2ProjectedTurnItem["item"],
    { type: "subagent" }
  >["status"];
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const live = isActiveSubagentStatus(props.status);
  const nowMs = useSecondClock(live);
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: props.status,
      startedAt: props.startedAt === null ? null : DateTime.formatIso(props.startedAt),
      completedAt: props.completedAt === null ? null : DateTime.formatIso(props.completedAt),
    },
    nowMs,
  );
  if (elapsedMs === null || elapsedMs === 0) return null;
  return (
    <Text
      fontSize={12}
      color={theme.muted}
      numberOfLines={1}
      iosRenderer="label"
      layout={{ flexShrink: 0 }}
    >
      {formatDuration(elapsedMs, m)}
    </Text>
  );
}

function SubagentStatusGlyph(props: {
  readonly status: Extract<
    OrchestrationV2ProjectedTurnItem["item"],
    { type: "subagent" }
  >["status"];
}) {
  const theme = useTheme();
  return (
    <View layout={{ width: 16, height: 16, alignItems: "center", justifyContent: "center" }}>
      {isActiveSubagentStatus(props.status) ? (
        <ActivityIndicator layout={{ width: 14, height: 14 }} />
      ) : props.status === "completed" ? (
        <Icon name="checkmark" size={12} color={theme.done} />
      ) : props.status === "failed" ? (
        <Icon name="xmark" size={12} color={theme.danger} />
      ) : (
        <View
          layout={{ width: 6, height: 6 }}
          style={{ background: theme.muted, cornerRadius: 3 }}
        />
      )}
    </View>
  );
}

function Subagents(props: {
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly continuesWorkLog: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef } = useActions();
  const openAgentThread = useOpenAgentThread();
  const liveAgents = useAtomValue(
    environmentThreadDetails.threadAtom(threadRef),
    (thread) => thread?.projection.subagents,
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId));
  const members = props.activities.flatMap(({ projectedItem }) =>
    projectedItem.item.type === "subagent" ? [projectedItem.item] : [],
  );
  const reach = useLinkedThreadReach(threadRef.environmentId, members);
  return (
    <View layout={props.continuesWorkLog ? ACTIVITY_GROUP_CONT : ACTIVITY_GROUP_END}>
      {members.map((item) => {
        const live = liveAgents?.find((candidate) => candidate.id === item.subagentId);
        const status = live?.status ?? item.status;
        const startedAt = live?.startedAt ?? item.startedAt;
        const completedAt = live?.completedAt ?? item.completedAt;
        const remote = live?.remoteChild ?? item.remoteChild;
        const childThreadId = live?.childThreadId ?? item.childThreadId;
        const provider = providers?.find(
          (candidate) => candidate.instanceId === item.providerInstanceId,
        );
        const driver = provider?.driver ?? (remote === undefined ? item.driver : undefined);
        const modelSlug = live?.model ?? live?.modelSelection?.model ?? null;
        const catalogModel =
          modelSlug === null
            ? undefined
            : provider?.models.find((candidate) => candidate.slug === modelSlug);
        const shortModelName =
          modelSlug === null
            ? null
            : ((catalogModel ? resolveModelShortName(catalogModel, provider?.driver) : undefined) ??
              catalogModel?.name ??
              formatModelSlugName(modelSlug));
        const effort = formatSubagentEffort({
          modelSlug,
          modelSelection: live?.modelSelection,
          provider,
        });
        const compactModel = shortModelName
          ? effort
            ? `${shortModelName} ${effort}`
            : shortModelName
          : null;
        const title = formatSubagentDisplayTitle(item.title || m(msg("Subagent")));
        const target = subagentThreadTarget(
          { childThreadId, remoteChild: remote },
          threadRef.environmentId,
          reach.ownConnection,
          reach.isLinked,
        );
        const rowContent = (
          <View
            layout={{
              minHeight: 32,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingTop: 2,
              paddingBottom: 2,
            }}
          >
            <View
              layout={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}
            >
              {driver === undefined ? (
                <Icon name="cpu" size={14} color={theme.iconMuted} />
              ) : (
                <ProviderIcon driver={driver} iconUrl={provider?.iconUrl} size={16} />
              )}
            </View>
            <View
              layout={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Text
                fontSize={14}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={1}
                iosRenderer="label"
                ellipsizeMode="tail"
                layout={{ flexShrink: 1, minWidth: 0 }}
              >
                {title}
              </Text>
              {remote === undefined ? null : (
                <Text
                  fontSize={12}
                  color={theme.muted}
                  numberOfLines={1}
                  iosRenderer="label"
                  layout={{ flexShrink: 0 }}
                >
                  {m(msg`on ${{ label: remote.label }}`)}
                </Text>
              )}
            </View>
            {compactModel === null ? null : (
              <Text
                fontSize={12}
                color={theme.muted}
                numberOfLines={1}
                iosRenderer="label"
                ellipsizeMode="tail"
                layout={{ flexShrink: 1, maxWidth: 112 }}
              >
                {compactModel}
              </Text>
            )}
            <SubagentElapsedLabel status={status} startedAt={startedAt} completedAt={completedAt} />
            <SubagentStatusGlyph status={status} />
          </View>
        );
        if (target === null) {
          return <View key={item.id}>{rowContent}</View>;
        }
        return (
          <Pressable key={item.id} onPress={() => openAgentThread(target, title)}>
            {rowContent}
          </Pressable>
        );
      })}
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
    return (
      <Subagents activities={entry.activities} continuesWorkLog={entry.continuesWorkLog === true} />
    );
  }
  if (isContextCompactionActivityGroup(entry)) {
    const stopped = first.lifecycleStatus === "stopped";
    const active = props.row.compactionActive && !stopped;
    const failure =
      item.type === "compaction" && item.status === "failed" ? item.summary?.trim() : undefined;
    return (
      <ThreadContextDivider
        label={active ? m(msg("Compacting context")) : first.summary}
        detail={failure}
        icon={
          item.status === "failed" ? "exclamationmark.circle" : "arrow.down.right.and.arrow.up.left"
        }
        failed={item.status === "failed"}
        active={active}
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
      return entry.message.role === "user" ? (
        <UserMessage entry={entry} compactionActive={props.row.compactionActive} />
      ) : (
        <AssistantMessage entry={entry} showMeta={props.row.showAssistantMeta} />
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
      return <SentMessageEntry text={entry.text} />;
    case "viewed-images":
      return <ViewedImagesEntry images={entry.images} />;
    case "html-render":
      return <HtmlRenderEntry entry={entry} />;
    case "mcp-app":
      return <McpAppEntry entry={entry} />;
  }
}

function SentMessageEntry(props: { readonly text: string }) {
  const { threadRef } = useActions();
  return (
    <View layout={SENT_MESSAGE_OUTER}>
      <MessageMarkdown threadRef={threadRef} text={props.text} />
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
  const { threadRef } = useActions();
  return (
    <TimelineHtmlRender
      environmentId={threadRef.environmentId}
      threadId={threadRef.threadId}
      render={props.entry.render}
    />
  );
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
