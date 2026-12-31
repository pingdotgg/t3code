import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { useServerConfigs } from "~/state/entities";
import { useAtomValue } from "@effect/atom-react";
import type { LegendListRef } from "@legendapp/list/react";
import { pingGroupTargets } from "@t3tools/client-runtime/state/ping-mentions";
import { pingRepliesOnly } from "@t3tools/client-runtime/state/ping-emoji";
import { PingEmojiProvider, usePingImagePreviews } from "./ping/PingEmojiAdminImages";
import { pingActivity, pingScope } from "@t3tools/client-runtime/state/ping-sidebar";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { messageReference } from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import { readReceiptSummary, receiptsOf } from "@t3tools/client-runtime/state/team-relay-presence";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  teamRelayConversationKey,
  teamRelayForwardComment,
  teamRelayForwardWithComment,
  type TeamRelayAttachment,
  type TeamRelayChatAction,
  type TeamRelayChatHistory,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArchiveIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { WorkspacePaneContext } from "../split/splitViewContext";
import { Button } from "../ui/button";
import { TeamRelayChannelInfoDialog } from "./TeamRelayChannelDialogs";
import {
  TeamRelayComposer,
  type RelayDrafts,
  type TeamRelayComposerSubmit,
} from "./TeamRelayComposer";
import { TeamRelayConversationHeader } from "./TeamRelayConversationHeader";
import { TeamRelayConversationIntro } from "./TeamRelayConversationIntro";
import { TeamRelayForwardDialog, TeamRelayShareFileDialog } from "./TeamRelayForwardDialog";
import { PingBookmarksBar } from "./ping/PingBookmarksBar";
import { pingFilesImagePreviews, triggerPingFileDownload } from "./ping/PingFilesHttp";
import { PingFilesPreviewDialog } from "./ping/PingFilesPreviewDialog";
import {
  PingConversationTabPanel,
  PingConversationTabs,
  usePingConversationLiveRefresh,
  type PingConversationTab,
} from "./ping/PingTabs";
import type { TeamRelayMessageCapabilities, TeamRelayMessageHandlers } from "./TeamRelayMessageRow";
import {
  TeamRelayReadReceiptLine,
  TeamRelayTypingIndicator,
  usePresenceClock,
} from "./TeamRelayPresence";
import { TeamRelayPersonPopover } from "./TeamRelayProfile";
import { TeamRelayRemoveDialog } from "./TeamRelayRemoveDialog";
import { TeamRelayThreadDrawer } from "./TeamRelayThreadDrawer";
import { TeamRelayThreadInviteDialog } from "./TeamRelayThreadInviteDialog";
import { TeamRelayTimeline } from "./TeamRelayTimeline";
import { TeamRelayWriteWindowBar } from "./TeamRelayWriteWindowBar";
import { usePingLinkPreviews } from "./ping/PingLinkPreviews";
import { PingSummaryDialog, usePingSummaries } from "./ping/PingSummaryDialog";
import { usePingSlashCommands } from "./ping/PingSlashCommands";
import { markMessagingConversationOnScreen } from "./messagingOnScreen";
import { presenceOf } from "./teamRelayAvatar.logic";
import {
  channelTimeline,
  cursorBefore,
  displayName,
  dmTitle,
  mergeConversation,
  nextReadCursor,
  saveBase64File,
  activeWriteWindows,
} from "./teamRelayChat.logic";
import { useOnPingMarkAllRead } from "./ping/usePingMarkAllRead";
import { openTeamRelayShareDialog } from "./teamRelayShareDialogState";
import { useSavedMessages } from "./usePingSidebar";
import { useTeamRelayChatAction } from "./useTeamRelayChatAction";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { syncSidebarModeForSection } from "~/sidebarModeStore";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

export interface TeamRelayJump {
  readonly key: number;
  readonly messageId: string;
  readonly thread?: boolean;
  /** The `fetchAround` page holding the message, when the server could fetch it. */
  readonly page: TeamRelayChatHistory | null;
}

export function TeamRelayConversationPane({
  drafts,
  environmentId,
  overview,
  conversation,
  isOrgAdmin,
  jump,
  onBack,
  onSearch,
  onOverviewChanged,
  children,
}: {
  readonly drafts: RelayDrafts;
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly conversation: TeamRelayConversation;
  readonly isOrgAdmin: boolean;
  readonly jump: TeamRelayJump | null;
  readonly onBack: () => void;
  readonly onSearch: () => void;
  readonly onOverviewChanged: () => void;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const newest = useEnvironmentQuery(
    teamRelayEnvironment.chatHistory({ environmentId, input: { conversation } }),
  );
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation } }),
  );
  const fetchPage = useAtomCommand(teamRelayEnvironment.chatHistoryPage, {
    label: "Messaging history",
    reportFailure: false,
  });
  const { act, failure, busy, setFailure } = useTeamRelayChatAction(environmentId);
  const shareAction = useAtomCommand(teamRelayEnvironment.threadShareAction, {
    label: "Thread invite",
    reportFailure: false,
  });
  const [inviting, setInviting] = useState<{ readonly rootId?: string } | null>(null);
  const reader = useTeamRelayChatAction(environmentId);
  const linkPreviews = usePingLinkPreviews(environmentId, conversation);
  const canSummarize = usePingSummaries(environmentId, conversation);
  const [summarizing, setSummarizing] = useState<{ readonly rootId: string | null } | null>(null);
  const conversationKey = teamRelayConversationKey(conversation);
  const scope = pingScope(environmentId, overview.me);
  const activity = useAtomValue(pingActivity(scope));
  const config = useServerConfigs().get(environmentId);
  const syncedThreads = isPingFeatureOn(config, "threads");
  const {
    saved,
    toggleSaved,
    remind,
    dialog: reminderDialog,
  } = useSavedMessages(scope, environmentId);
  const inSplitPane = useContext(WorkspacePaneContext)?.isSplit === true;
  const [older, setOlder] = useState<ReadonlyArray<TeamRelayChatHistory>>(
    jump?.page ? [jump.page] : [],
  );
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [editing, setEditing] = useState<TeamRelayChatMessage | null>(null);
  const [removing, setRemoving] = useState<TeamRelayChatMessage | null>(null);
  const [forwarding, setForwarding] = useState<TeamRelayChatMessage | null>(null);
  const [activeTab, setActiveTab] = useState<PingConversationTab>("messages");
  const [previewingFile, setPreviewingFile] = useState<{
    readonly attachment: TeamRelayAttachment;
    readonly messageId?: string;
  } | null>(null);
  const [sharingFile, setSharingFile] = useState<TeamRelayAttachment | null>(null);
  const filesEnabled =
    isPingFeatureOn(useServerConfigs().get(environmentId), "files") &&
    conversation._tag === "group";
  const groupId = conversation._tag === "group" ? conversation.groupId : null;
  usePingConversationLiveRefresh({
    environmentId,
    groupId,
    enabled: filesEnabled,
    live: live.data,
  });
  const onMessagesTab = !filesEnabled || activeTab === "messages";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Messaging notifications skip the conversation only while its Messages tab is shown.
  useEffect(
    () =>
      onMessagesTab ? markMessagingConversationOnScreen(conversationKey, inSplitPane) : undefined,
    [conversationKey, inSplitPane, onMessagesTab],
  );
  const linkedReply = jump?.page?.messages.find((message) => message.id === jump.messageId)?.rootId;
  const [threadRoot, setThreadRoot] = useState<string | null>(
    linkedReply ?? (jump?.thread ? jump.messageId : null),
  );
  const list = useRef<LegendListRef>(null);
  const [awayFromEnd, setAwayFromEnd] = useState<string | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [holdRead, setHoldRead] = useState(false);
  const threadInvoker = useRef<HTMLElement | null>(null);
  const channelColumn = useRef<HTMLDivElement>(null);
  const [sourceShown, setSourceShown] = useState<string | null>(null);
  const threadPane = useRef<HTMLElement>(null);
  /** The message in the open thread that a summary's link led to. */
  const [cited, setCited] = useState<string | null>(null);
  const lastMarked = useRef<string | null>(null);

  const channel =
    conversation._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const confidential = conversation._tag === "confidential";
  const archived = channel?.archived === true;
  const pages = newest.data ? [newest.data, ...older] : older;
  const items = mergeConversation(pages, live.data);
  const stream = channelTimeline(items);
  const [boundary, setBoundary] = useState(
    () => channel?.readCursor ?? (channel?.unreadCount ? { at: 0, eventId: "" } : undefined),
  );
  const firstUnread = boundary
    ? stream.findIndex(
        (item) =>
          item.message.createdAt > boundary.at ||
          (item.message.createdAt === boundary.at && item.id > boundary.eventId),
      )
    : -1;
  const awayIndex = awayFromEnd ? stream.findIndex((item) => item.id === awayFromEnd) : -1;
  const newCount = awayIndex < 0 ? 0 : stream.length - awayIndex - 1;
  const replies = new Map<string, TeamRelayChatMessage[]>();
  for (const item of items) {
    if (!item.message.rootId || item.removed) continue;
    const group = replies.get(item.message.rootId) ?? [];
    group.push(item.message);
    replies.set(item.message.rootId, group);
  }
  const lastPage = older.at(-1) ?? newest.data;
  const hasMore = lastPage?.hasMore === true;
  const member = confidential || channel?.member === true;
  const canPost = !archived && member;
  const title = confidential
    ? displayName(conversation.peer, overview.people)
    : channel?.kind === "dm"
      ? dmTitle(channel, overview)
      : (channel?.name ?? conversation.groupId);
  const channelLabel = channel && channel.kind !== "dm" ? `#${title}` : title;
  const jumpIndex = jump
    ? stream.findIndex((item) => item.id === (linkedReply ?? jump.messageId))
    : -1;
  const pinned = (channel?.pins ?? []).flatMap((id) => {
    const item = items.find((candidate) => candidate.id === id);
    return item ? [item] : [];
  });
  const plain = groupId !== null && !archived;
  const mentionsOn = isPingFeatureOn(config, "mentions");
  const can: TeamRelayMessageCapabilities = {
    reply: plain && member,
    react: plain && member,
    edit: plain,
    pin: plain && member,
    markUnread: true,
    forward: groupId !== null,
    groupMentions: mentionsOn,
  };
  const readCursor =
    !onMessagesTab || holdRead || awayFromEnd ? null : nextReadCursor(items, channel?.readCursor);
  const presenceNow = usePresenceClock();
  const groups = mentionsOn
    ? pingGroupTargets({ overview, channel, presence: live.data?.presence, now: presenceNow })
    : undefined;
  const [previewsShown, setPreviewsShown] = useState(true);
  const onSummarize = canSummarize && channel ? () => setSummarizing({ rootId: null }) : undefined;
  const slash = usePingSlashCommands({
    environmentId,
    overview,
    channel,
    isOrgAdmin,
    onOverviewChanged,
    onLeft: onBack,
    onShowPreviews: setPreviewsShown,
    onSummarize,
  });
  /** Where command answers show: this conversation, or one of its threads. */
  const placeOf = (rootId: string | null) => JSON.stringify([scope, conversationKey, rootId]);
  // Typing and receipts are separate runs: a relay that doesn't take them yet shows no error.
  const quiet = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging presence",
    reportFailure: false,
  });
  const lastTyped = useRef(0);
  const onTyping =
    groupId !== null && !archived
      ? () => {
          const now = Date.now();
          if (now - lastTyped.current < 3000) return;
          lastTyped.current = now;
          void quiet({ environmentId, input: { _tag: "typing", groupId } });
        }
      : undefined;
  const receipt =
    groupId !== null
      ? readReceiptSummary({
          messages: stream.flatMap((item) => (!item.removed ? [item.message] : [])),
          receipts: receiptsOf(pages, live.data),
          me: overview.me,
          people: overview.people,
          members: channel?.members ?? [],
          kind: channel?.kind === "dm" ? "dm" : "channel",
        })
      : null;
  const openSharedThread = (sharedGroupId: string) => {
    syncSidebarModeForSection("code");
    void navigate({ to: "/shared/$groupId", params: { groupId: sharedGroupId } });
  };
  const messagePerson = async (pubkey: string) => {
    const result = await act({ _tag: "startDm", people: [pubkey] });
    if (!result?.groupId) return;
    onOverviewChanged();
    void navigate({
      to: "/ping/chat",
      search: { c: teamRelayConversationKey({ _tag: "group", groupId: result.groupId }) },
    });
  };

  const markRead = useEffectEvent((cursor: NonNullable<typeof readCursor>) => {
    if (lastMarked.current === cursor.eventId) return;
    lastMarked.current = cursor.eventId;
    void reader.act({ _tag: "setReadCursor", conversation, cursor });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the relay's read cursor in step with the newest message this pane shows.
  useEffect(() => {
    if (readCursor !== null) markRead(readCursor);
  }, [readCursor]);

  const loadOlder = async () => {
    const oldest = items[0];
    if (!hasMore || loadingOlder || !oldest) return;
    setLoadingOlder(true);
    const result = await fetchPage({
      environmentId,
      input: {
        conversation,
        before: oldest.message.createdAt,
        ...(lastPage?.nextCursor ? { cursor: lastPage.nextCursor } : {}),
      },
    });
    setLoadingOlder(false);
    if (result._tag === "Success") setOlder((current) => [...current, result.value]);
  };

  const refreshing = async (input: TeamRelayChatAction) => {
    const result = await act(input);
    if (result !== null) onOverviewChanged();
    return result;
  };

  const send = async (submit: TeamRelayComposerSubmit, rootId?: string, alsoToChannel = false) => {
    setHoldRead(false);
    let input: TeamRelayChatAction;
    if (editing !== null && groupId !== null && rootId === undefined) {
      input = {
        _tag: "edit",
        groupId,
        eventId: editing.id,
        // A forward's edit changes only the comment; the quote stays for clients without forwards.
        content: editing.forwarded
          ? teamRelayForwardWithComment(editing.content, submit.content)
          : submit.content,
        clientOperationId: submit.clientOperationId,
      };
    } else if (submit.bot && groupId) {
      input = {
        _tag: "botCommand",
        groupId,
        bot: submit.bot,
        mentions: submit.mentions,
        ...(rootId && alsoToChannel ? { alsoToChannel: true } : {}),
        content: submit.content,
        ...(rootId ? { rootId } : {}),
      };
    } else if (conversation._tag === "confidential") {
      input = {
        _tag: "sendConfidential",
        peer: conversation.peer,
        content: submit.content,
        clientOperationId: submit.clientOperationId,
      };
    } else {
      input = {
        _tag: "post",
        groupId: conversation.groupId,
        content: submit.content,
        clientOperationId: submit.clientOperationId,
        ...(submit.attachments.length > 0 ? { attachments: submit.attachments } : {}),
        ...(submit.mentions.length > 0 ? { mentions: submit.mentions } : {}),
        ...(submit.groupMention ? { groupMention: submit.groupMention } : {}),
        ...(submit.userGroups ? { userGroups: submit.userGroups } : {}),
        ...(rootId !== undefined
          ? { rootId, ...(submit.replyTo ? { replyTo: submit.replyTo } : {}) }
          : {}),
        ...(rootId !== undefined && alsoToChannel ? { alsoToChannel: true } : {}),
      };
    }
    const result = await act(input);
    const ok = result !== null;
    if (ok && input._tag !== "edit") {
      activity.sent({
        key: conversationKey,
        ...(result.eventId ? { messageId: result.eventId } : {}),
        ...(rootId ? { rootId } : {}),
        excerpt: confidential ? "" : submit.content.slice(0, 120),
      });
    }
    if (ok && rootId === undefined) setEditing(null);
    return ok;
  };

  const imagePreviews = pingFilesImagePreviews(
    environmentId,
    filesEnabled,
    usePingImagePreviews(environmentId),
  );

  const download = async (attachment: TeamRelayAttachment) => {
    setFailure(null);
    if (filesEnabled) {
      const result = await triggerPingFileDownload(environmentId, attachment, messages);
      if (!result.ok) setFailure(result.error);
      return;
    }
    const result = await act({ _tag: "download", sha256: attachment.sha256 });
    if (result?.file) saveBase64File(attachment.name, result.file.mime, result.file.dataBase64);
  };

  const closeThread = () => {
    setThreadRoot(null);
    setSourceShown(null);
    setCited(null);
    const invoker = threadInvoker.current;
    threadInvoker.current = null;
    requestAnimationFrame(() => invoker?.isConnected && invoker.focus());
  };

  const handlers: TeamRelayMessageHandlers = {
    ...(groupId && overview.messageActions
      ? {
          onBotAction: (eventId: string, button: string) =>
            void act({ _tag: "botAction", groupId, eventId, button }),
        }
      : {}),
    ...(syncedThreads && groupId && member && channel?.kind !== "t3_thread"
      ? { pingThread: { environmentId, groupId, overview, items } }
      : {}),
    isSaved: (message) => saved.some((entry) => entry.messageId === message.id),
    ...(!confidential && remind
      ? {
          onRemind: (message: TeamRelayChatMessage) =>
            remind({
              ...messageReference({ conversationKey, overview, message }),
              savedAt: Date.now(),
            }),
        }
      : {}),
    onSave: (message) =>
      toggleSaved({
        ...messageReference({ conversationKey, overview, message }),
        savedAt: Date.now(),
      }),
    messageLink: (message) => {
      const location = router.buildLocation({
        to: "/ping/chat",
        search: { c: teamRelayConversationKey(conversation), m: message.id },
      });
      return new URL(router.history.createHref(location.publicHref), window.location.href).href;
    },
    onReply: (messageId, invoker) => {
      threadInvoker.current = invoker;
      if (!syncedThreads)
        activity.visitThread(
          conversationKey,
          messageId,
          items.find((item) => item.id === messageId)?.message.content ?? "",
        );
      setThreadRoot(messageId);
      setSourceShown(null);
      setCited(null);
    },
    onEdit: (message) => {
      setThreadRoot(null);
      setEditing(message);
    },
    onRemove: (message) => setRemoving(message),
    onForward: (message) => setForwarding(message),
    onReact: (message, emoji, mine) => {
      if (groupId === null) return;
      void act(
        mine?.myEventId
          ? { _tag: "delete", groupId, eventId: mine.myEventId }
          : { _tag: "react", groupId, eventId: message.id, author: message.author, emoji },
      );
    },
    onPin: (message, pin) => {
      if (groupId !== null)
        void refreshing({ _tag: "pin", groupId, eventId: message.id, pinned: pin });
    },
    onMarkUnread: (messageId) => {
      setHoldRead(true);
      lastMarked.current = null;
      const cursor = cursorBefore(items, messageId);
      setBoundary(cursor ?? { at: 0, eventId: "" });
      void refreshing({
        _tag: "setReadCursor",
        conversation,
        cursor,
      });
    },
    onDownload: (attachment) => void download(attachment),
    filesEnabled,
    onPreviewFile: filesEnabled ? (attachment) => setPreviewingFile({ attachment }) : undefined,
    onShareFile:
      filesEnabled && groupId !== null ? (attachment) => setSharingFile(attachment) : undefined,
    ...(previewsShown ? { imagePreviews } : {}),
    linkPreviews,
    onAnswer: (approval, decision, writeWindow) =>
      void act({
        _tag: "threadAction",
        groupId: approval.groupId,
        action: "answer_approval",
        requestId: approval.requestId,
        decision,
        ...(writeWindow === undefined ? {} : { writeWindow }),
      }),
    renderPerson: (pubkey, children) => (
      <TeamRelayPersonPopover
        pubkey={pubkey}
        overview={overview}
        presence={presenceOf(pubkey, overview.people, live.data?.presence, presenceNow)}
        trigger={children}
        onMessage={(person) => void messagePerson(person)}
      />
    ),
    onOpenThread: openSharedThread,
    invites: {
      onJoin: (message) => {
        if (groupId !== null)
          void refreshing({ _tag: "redeemThreadInvite", groupId, eventId: message.id });
      },
      onOpenShared: openSharedThread,
      onOpenOwn: (threadId) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams({ environmentId, threadId }),
        }),
      onManage: (threadId) => openTeamRelayShareDialog({ environmentId, threadId }),
      onRevoke: (invite) =>
        void shareAction({
          environmentId,
          input: { _tag: "revokeInvite", inviteId: invite.inviteId },
        }).then((result) => {
          if (result._tag !== "Success")
            setFailure(
              teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`,
            );
        }),
    },
  };
  const invite = confidential
    ? { onInvite: () => {}, disabled: gt`Not available in confidential DMs` }
    : plain && member
      ? { onInvite: () => setInviting({}) }
      : undefined;

  const editLast = () => {
    for (let index = stream.length - 1; index >= 0; index -= 1) {
      const item = stream[index]!;
      if (item.message.author === overview.me && !item.message.sentByWebhook && !item.removed) {
        setEditing(item.message);
        return;
      }
    }
  };

  const writeWindows = activeWriteWindows(items, overview.me, Math.floor(presenceNow / 1000));

  const jumpToMessage = (messageId: string) => {
    setActiveTab("messages");
    const loaded = stream.find((candidate) => candidate.id === messageId);
    if (loaded) {
      setSourceShown(messageId);
      requestAnimationFrame(() => {
        void list.current?.scrollToItem({ item: loaded, animated: false, viewPosition: 0.3 });
      });
      return;
    }
    void navigate({
      to: "/ping/chat",
      search: { c: conversationKey, m: messageId },
    });
  };

  const header = (
    <TeamRelayConversationHeader
      environmentId={environmentId}
      presence={live.data?.presence}
      overview={overview}
      conversation={conversation}
      channel={channel}
      title={title}
      pinned={pinned}
      busy={busy}
      onJoin={() => channel && void refreshing({ _tag: "join", groupId: channel.groupId })}
      onSearch={onSearch}
      onDetails={() => setInfoOpen(true)}
      onSummarize={onSummarize}
      threadOpen={threadRoot !== null}
      hidePinsButton={filesEnabled}
    />
  );

  // Narrow panes stack the thread over the channel, so showing the source closes the thread.
  const showSource = (rootId: string) => {
    const item = stream.find((candidate) => candidate.id === rootId);
    if (!item) return;
    if (channelColumn.current?.checkVisibility({ visibilityProperty: true }) === false)
      closeThread();
    else setSourceShown(rootId);
    void list.current?.scrollToItem({ item, animated: false, viewPosition: 0.3 });
  };

  /** Shows a message a summary cites, a reply in its thread. */
  const openCited = (eventId: string) => {
    const inThread = () => threadPane.current?.querySelector(`[data-message-id="${eventId}"]`);
    const { rootId = null } = items.find((item) => item.id === eventId)?.message ?? {};
    const citedIn = inThread() ? threadRoot : rootId;
    if (citedIn === null) {
      if (channelColumn.current?.checkVisibility({ visibilityProperty: true }) === false)
        closeThread();
      setCited(null);
      jumpToMessage(eventId);
      return;
    }
    if (citedIn !== threadRoot) handlers.onReply(citedIn, null);
    setCited(eventId);
    requestAnimationFrame(() => inThread()?.scrollIntoView({ block: "center" }));
  };

  const [today, setToday] = useState(() => new Date());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh calendar labels at local midnight, including across DST changes.
  useEffect(() => {
    const midnight = new Date(today);
    midnight.setHours(24, 0, 0, 0);
    const timer = setTimeout(
      () => setToday(new Date()),
      Math.max(0, midnight.getTime() - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [today]);
  /** Reads this conversation to its end, also after it was marked unread by hand. */
  const readToEnd = () => {
    setHoldRead(false);
    setBoundary(undefined);
    const cursor = nextReadCursor(items, holdRead ? undefined : channel?.readCursor);
    if (cursor) markRead(cursor);
  };
  useOnPingMarkAllRead(environmentId, readToEnd);
  const escape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        '[role="dialog"],[role="alertdialog"],[role="menu"],[data-slot$="popup"]',
      )
    )
      return;
    if (threadRoot) {
      closeThread();
      return;
    }
    if (onMessagesTab) readToEnd();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape also works immediately after selecting a channel from the sidebar.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => escape(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <PingEmojiProvider
      source={imagePreviews}
      environmentId={environmentId}
      overview={overview}
      live={live.data}
      now={presenceNow}
      onMessage={(person) => void messagePerson(person)}
    >
      {reminderDialog}
      <div
        {...workspaceAreaProps("conversation", 1)}
        className="relative flex min-h-0 min-w-0 flex-1 [--chat-content-max-width:100%]"
      >
        <div
          ref={channelColumn}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col",
            threadRoot && "invisible absolute inset-0 @3xl/messaging:visible @3xl/messaging:static",
          )}
        >
          {header}
          {filesEnabled && groupId !== null ? (
            <>
              <PingConversationTabs
                active={activeTab}
                onChange={setActiveTab}
                pinCount={channel?.pins?.length ?? 0}
              />
              <PingBookmarksBar environmentId={environmentId} groupId={groupId} canEdit={canPost} />
              {activeTab !== "messages" && failure ? (
                <p
                  className="border-b border-destructive/30 bg-destructive/5 px-3 py-1.5 text-destructive text-xs @md/messaging:px-5"
                  role="alert"
                >
                  {failure}
                </p>
              ) : null}
            </>
          ) : null}
          {children}
          {filesEnabled && groupId !== null && activeTab !== "messages" ? (
            <PingConversationTabPanel
              activeTab={activeTab}
              environmentId={environmentId}
              groupId={groupId}
              overview={overview}
              canPin={can.pin}
              onPreview={(attachment, messageId) => setPreviewingFile({ attachment, messageId })}
              onDownload={(attachment) => void download(attachment)}
              onShare={setSharingFile}
              onJump={jumpToMessage}
              onChanged={onOverviewChanged}
            />
          ) : (
            <section
              aria-label={title}
              role={filesEnabled ? "tabpanel" : undefined}
              id={filesEnabled ? "ping-tabpanel-messages" : undefined}
              aria-labelledby={filesEnabled ? "ping-tab-messages" : undefined}
              className="@container/pane flex min-h-0 min-w-0 flex-1 flex-col"
            >
              {jump && jumpIndex === -1 ? (
                <p
                  className="border-b bg-muted/40 px-3 py-1.5 text-messaging-muted text-xs @md/pane:px-5"
                  role="status"
                >
                  {gt`That message is further back. Scroll up to find it.`}
                </p>
              ) : null}
              <TeamRelayTimeline
                listRef={list}
                status={
                  newest.isPending && newest.data === null
                    ? "loading"
                    : newest.error && newest.data === null
                      ? "error"
                      : "ready"
                }
                error={newest.error}
                onRetry={() => newest.refresh()}
                stream={stream}
                replies={replies}
                overview={overview}
                intro={
                  hasMore ? null : (
                    <TeamRelayConversationIntro
                      presence={live.data?.presence}
                      overview={overview}
                      conversation={conversation}
                      channel={channel}
                      title={title}
                      canEdit={channel !== undefined && member && !archived}
                      onAddPeople={() => setInfoOpen(true)}
                      onEditDetails={() => setInfoOpen(true)}
                    />
                  )
                }
                firstUnread={firstUnread}
                jumpIndex={jumpIndex}
                highlightedId={sourceShown ?? jump?.messageId}
                today={today}
                loadingOlder={loadingOlder}
                awayFromEnd={awayFromEnd !== null}
                newCount={newCount}
                can={can}
                handlers={handlers}
                busy={busy}
                onAwayChange={(away) => setAwayFromEnd(away ? stream.at(-1)!.id : null)}
                onStartReached={() => void loadOlder()}
                receipt={
                  receipt
                    ? {
                        messageId: receipt.messageId,
                        line: <TeamRelayReadReceiptLine summary={receipt} overview={overview} />,
                      }
                    : null
                }
                localReplies={slash.repliesIn(placeOf(null))}
              />
              {writeWindows.map((window) => (
                <TeamRelayWriteWindowBar
                  key={window.grantId}
                  expiresAt={window.expiresAt}
                  busy={busy}
                  onEnd={() =>
                    void act({
                      _tag: "threadAction",
                      groupId: window.groupId,
                      action: "answer_approval",
                      endWriteWindow: window.grantId,
                    })
                  }
                />
              ))}
              <div className="w-full px-3 pt-2 pb-3 @md/pane:px-5">
                <div className="chat-content-lane">
                  {archived ? (
                    <div className="flex flex-wrap items-center gap-2 text-messaging-muted text-sm">
                      <ArchiveIcon aria-hidden className="size-4" />
                      <span className="flex-1">{gt`This channel is archived. Its history is kept forever and can't be changed.`}</span>
                      {isOrgAdmin ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void refreshing({ _tag: "restoreChannel", groupId: groupId! })
                          }
                        >
                          <T>Restore channel</T>
                        </Button>
                      ) : null}
                    </div>
                  ) : !member ? (
                    <div className="flex flex-wrap items-center gap-2 text-messaging-muted text-sm">
                      <span className="flex-1">{gt`Join ${{ channel: channelLabel }} to post here.`}</span>
                      {channel?.kind === "public" ? (
                        <Button
                          size="xs"
                          disabled={busy}
                          onClick={() =>
                            void refreshing({ _tag: "join", groupId: channel.groupId })
                          }
                        >
                          <T context="join a chat channel">Join</T>
                        </Button>
                      ) : null}
                    </div>
                  ) : pingRepliesOnly(channel) && editing === null ? (
                    <p className="text-messaging-muted text-sm">
                      <T>Only admins can post here. You can reply in threads.</T>
                    </p>
                  ) : (
                    <div className="relative">
                      <TeamRelayTypingIndicator live={live.data} overview={overview} />
                      <TeamRelayComposer
                        key={editing?.id ?? "new"}
                        onTyping={editing === null ? onTyping : undefined}
                        banner={
                          editing !== null ? (
                            <div className="flex px-2 items-center gap-2 text-messaging-muted text-xs">
                              <T>
                                Editing a message. Others see it marked edited; the original is
                                kept.
                              </T>
                              <Button size="xs" variant="ghost" onClick={() => setEditing(null)}>
                                <T>Cancel</T>
                              </Button>
                            </div>
                          ) : null
                        }
                        drafts={drafts}
                        draftKey={editing ? null : conversationKey}
                        environmentId={environmentId}
                        overview={overview}
                        groupId={groupId}
                        channelName={channelLabel}
                        members={channel?.members ?? []}
                        initialDraft={
                          editing?.forwarded
                            ? teamRelayForwardComment(editing.content)
                            : (editing?.content ?? "")
                        }
                        autoFocus={editing !== null}
                        label={gt`Message ${{ channel: channelLabel }}`}
                        placeholder={
                          confidential
                            ? gt`Confidential message`
                            : gt`Message ${{ channel: channelLabel }}`
                        }
                        submitLabel={editing !== null ? gt`Save` : gt`Send`}
                        allowAttachments={plain && editing === null}
                        allowMentions={plain && editing === null}
                        busy={busy}
                        onSubmit={(submit) => send(submit)}
                        onEditLast={plain ? editLast : undefined}
                        onEscape={editing !== null ? () => setEditing(null) : undefined}
                        invite={editing === null ? invite : undefined}
                        commands={editing === null ? slash.commandsIn(placeOf(null)) : undefined}
                        groups={editing === null ? groups : undefined}
                      />
                      {confidential ? (
                        <p className="mt-1 text-messaging-muted text-xs">
                          {gt`Only you and this person can read it. Files, threads and reactions aren't available in confidential DMs.`}
                        </p>
                      ) : null}
                    </div>
                  )}
                  {failure ? (
                    <p className="mt-1 text-destructive text-xs" role="alert">
                      {failure}
                    </p>
                  ) : null}
                </div>
              </div>
            </section>
          )}
        </div>
        {threadRoot !== null && groupId !== null ? (
          <TeamRelayThreadDrawer
            key={threadRoot}
            ref={threadPane}
            {...{ drafts, environmentId, overview, groupId }}
            channelName={channelLabel}
            members={channel?.members ?? []}
            highlightedId={jump?.messageId}
            citedId={cited}
            rootId={threadRoot}
            items={items}
            can={can}
            handlers={handlers}
            canWrite={canPost}
            busy={busy}
            onPost={(submit, alsoToChannel) => send(submit, threadRoot, alsoToChannel)}
            onShowSource={
              stream.some((item) => item.id === threadRoot)
                ? () => showSource(threadRoot)
                : undefined
            }
            onClose={closeThread}
            commands={slash.commandsIn(placeOf(threadRoot))}
            groups={groups}
            localReplies={slash.repliesIn(placeOf(threadRoot))}
            onInvite={
              invite && !confidential ? () => setInviting({ rootId: threadRoot }) : undefined
            }
            onSummarize={canSummarize ? () => setSummarizing({ rootId: threadRoot }) : undefined}
          />
        ) : null}
        {inviting && groupId !== null ? (
          <TeamRelayThreadInviteDialog
            environmentId={environmentId}
            overview={overview}
            conversation={groupId}
            rootId={inviting.rootId}
            onClose={() => setInviting(null)}
          />
        ) : null}
        {summarizing ? (
          <PingSummaryDialog
            {...{ environmentId, overview, conversation, items }}
            threadRootId={summarizing.rootId}
            title={channelLabel}
            openedAt={boundary}
            onOpenMessage={openCited}
            onClose={() => setSummarizing(null)}
          />
        ) : null}
        {infoOpen && channel ? (
          <TeamRelayChannelInfoDialog
            environmentId={environmentId}
            overview={overview}
            channel={channel}
            isOrgAdmin={isOrgAdmin}
            onClose={() => setInfoOpen(false)}
            onChanged={onOverviewChanged}
            onLeft={() => {
              setInfoOpen(false);
              onBack();
            }}
          />
        ) : null}
        {slash.dialog}
        {forwarding !== null && groupId !== null ? (
          <TeamRelayForwardDialog
            environmentId={environmentId}
            overview={overview}
            sourceGroupId={groupId}
            message={forwarding}
            filesEnabled={filesEnabled}
            onClose={() => setForwarding(null)}
          />
        ) : null}
        {previewingFile !== null ? (
          <PingFilesPreviewDialog
            environmentId={environmentId}
            attachment={previewingFile.attachment}
            onDownload={() => void download(previewingFile.attachment)}
            onShare={groupId !== null ? () => setSharingFile(previewingFile.attachment) : undefined}
            onJump={
              previewingFile.messageId ? () => jumpToMessage(previewingFile.messageId!) : undefined
            }
            onClose={() => setPreviewingFile(null)}
          />
        ) : null}
        {sharingFile !== null && groupId !== null ? (
          <TeamRelayShareFileDialog
            environmentId={environmentId}
            overview={overview}
            sourceGroupId={groupId}
            attachment={sharingFile}
            onClose={() => setSharingFile(null)}
          />
        ) : null}
        <TeamRelayRemoveDialog
          message={removing}
          onClose={() => setRemoving(null)}
          onRemove={(eventId) => groupId && void act({ _tag: "delete", groupId, eventId })}
        />
      </div>
    </PingEmojiProvider>
  );
}
