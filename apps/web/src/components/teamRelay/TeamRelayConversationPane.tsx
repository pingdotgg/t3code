import type { LegendListRef } from "@legendapp/list/react";
import { readReceiptSummary, receiptsOf } from "@t3tools/client-runtime/state/team-relay-presence";
import {
  teamRelayConversationKey,
  teamRelayForwardComment,
  teamRelayForwardWithComment,
  teamRelayThreadActionAllowed,
  type TeamRelayAttachment,
  type TeamRelayChatAction,
  type TeamRelayChatHistory,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArchiveIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { threadHostOnline } from "@t3tools/client-runtime/state/team-relay-thread-invites";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";

import { useNowMinuteSeconds } from "~/hooks/useNowMinute";
import { buildThreadRouteParams } from "~/threadRoutes";
import { openTeamRelayShareDialog } from "./teamRelayShareDialogState";
import { TeamRelayThreadInviteDialog } from "./TeamRelayThreadInviteDialog";

import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import type { TeamRelayImagePreviewSource } from "./TeamRelayAttachments";
import { TeamRelayChannelInfoDialog } from "./TeamRelayChannelDialogs";
import {
  TeamRelayComposer,
  type RelayDrafts,
  type TeamRelayComposerSubmit,
} from "./TeamRelayComposer";
import { WorkspacePaneContext } from "../split/splitViewContext";
import { markMessagingConversationOnScreen } from "./messagingOnScreen";
import { TeamRelayConversationHeader } from "./TeamRelayConversationHeader";
import { TeamRelayConversationIntro } from "./TeamRelayConversationIntro";
import { TeamRelayForwardDialog } from "./TeamRelayForwardDialog";
import type { TeamRelayMessageCapabilities, TeamRelayMessageHandlers } from "./TeamRelayMessageRow";
import { TeamRelayPeopleProvider, TeamRelayPersonPopover } from "./TeamRelayProfile";
import {
  TeamRelayReadReceiptLine,
  TeamRelayTypingIndicator,
  usePresenceClock,
} from "./TeamRelayPresence";
import { presenceOf } from "./teamRelayAvatar.logic";
import { TeamRelayThreadDrawer } from "./TeamRelayThreadDrawer";
import { TeamRelayTimeline } from "./TeamRelayTimeline";
import {
  channelTimeline,
  cursorBefore,
  displayName,
  dmTitle,
  mergeConversation,
  nextReadCursor,
  pendingRequests,
  saveBase64File,
  activeWriteWindows,
} from "./teamRelayChat.logic";
import { TeamRelayWriteWindowBar } from "./TeamRelayWriteWindowBar";
import {
  cachedTeamRelayImagePreview,
  loadTeamRelayImagePreview,
} from "./teamRelayImagePreview.logic";
import { useTeamRelayChatAction } from "./useTeamRelayChatAction";

export interface TeamRelayJump {
  readonly key: number;
  readonly messageId: string;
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
  const nowSeconds = useNowMinuteSeconds();
  const reader = useTeamRelayChatAction(environmentId);
  const conversationKey = teamRelayConversationKey(conversation);
  const inSplitPane = useContext(WorkspacePaneContext)?.isSplit === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Messaging notifications skip the conversation this pane shows while it is mounted.
  useEffect(
    () => markMessagingConversationOnScreen(conversationKey, inSplitPane),
    [conversationKey, inSplitPane],
  );
  const [older, setOlder] = useState<ReadonlyArray<TeamRelayChatHistory>>(
    jump?.page ? [jump.page] : [],
  );
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [editing, setEditing] = useState<TeamRelayChatMessage | null>(null);
  const [removing, setRemoving] = useState<TeamRelayChatMessage | null>(null);
  const [forwarding, setForwarding] = useState<TeamRelayChatMessage | null>(null);
  const linkedReply = jump?.page?.messages.find((message) => message.id === jump.messageId)?.rootId;
  const [threadRoot, setThreadRoot] = useState<string | null>(linkedReply ?? null);
  const list = useRef<LegendListRef>(null);
  const [awayFromEnd, setAwayFromEnd] = useState<string | null>(null);
  const [promptMode, setPromptMode] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [holdRead, setHoldRead] = useState(false);
  const threadInvoker = useRef<HTMLElement | null>(null);
  const channelColumn = useRef<HTMLDivElement>(null);
  const [sourceShown, setSourceShown] = useState<string | null>(null);
  const lastMarked = useRef<string | null>(null);

  const channel =
    conversation._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const groupId = conversation._tag === "group" ? conversation.groupId : null;
  const confidential = conversation._tag === "confidential";
  const thread = channel?.kind === "t3_thread" ? channel : undefined;
  const archived = channel?.archived === true;
  const level = thread ? (thread.owner ? "full" : (thread.level ?? "view")) : null;
  const pages = newest.data ? [newest.data, ...older] : older;
  // Someone else's thread is driven by their copy of The Hub: while it's offline, only comments wait.
  const hostOnline = thread
    ? threadHostOnline({
        channel: thread,
        activity: [...pages.flatMap((page) => page.activity), ...(live.data?.activity ?? [])],
        now: nowSeconds,
      })
    : undefined;
  const threadDeleted = thread?.threadDeleted === true;
  const hostOffline = thread !== undefined && !thread.owner && hostOnline === false;
  const canThread = (action: Parameters<typeof teamRelayThreadActionAllowed>[1]) =>
    level !== null &&
    !threadDeleted &&
    (!hostOffline || action === "view" || action === "comment") &&
    teamRelayThreadActionAllowed(level, action);
  const prompting = promptMode && canThread("send_prompt");
  const items = mergeConversation(pages, live.data);
  const stream = thread ? items : channelTimeline(items);
  const [boundary, setBoundary] = useState(
    () => channel?.readCursor ?? (channel?.unreadCount ? { at: 0, eventId: "" } : undefined),
  );
  const firstUnread = boundary
    ? stream.findIndex(
        (item) =>
          item.kind === "message" &&
          (item.message.createdAt > boundary.at ||
            (item.message.createdAt === boundary.at && item.id > boundary.eventId)),
      )
    : -1;
  const awayIndex = awayFromEnd ? stream.findIndex((item) => item.id === awayFromEnd) : -1;
  const newCount = awayIndex < 0 ? 0 : stream.length - awayIndex - 1;
  const replies = new Map<string, TeamRelayChatMessage[]>();
  for (const item of items) {
    if (item.kind !== "message" || !item.message.rootId || item.removed) continue;
    const group = replies.get(item.message.rootId) ?? [];
    group.push(item.message);
    replies.set(item.message.rootId, group);
  }
  const lastPage = older.at(-1) ?? newest.data;
  const hasMore = lastPage?.hasMore === true;
  const member = confidential || channel?.member === true;
  const canPost = !archived && member && (thread ? canThread("comment") : true);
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
    return item?.kind === "message" ? [item] : [];
  });
  const plain = groupId !== null && !thread && !archived;
  const can: TeamRelayMessageCapabilities = {
    reply: plain && member,
    react: plain && member,
    edit: plain,
    pin: plain && member,
    markUnread: true,
    forward: groupId !== null,
  };
  const readCursor = holdRead || awayFromEnd ? null : nextReadCursor(items, channel?.readCursor);
  const presenceNow = usePresenceClock();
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
    groupId !== null && !thread
      ? readReceiptSummary({
          messages: stream.flatMap((item) =>
            item.kind === "message" && !item.removed ? [item.message] : [],
          ),
          receipts: receiptsOf(pages, live.data),
          me: overview.me,
          people: overview.people,
          members: channel?.members ?? [],
          kind: channel?.kind === "dm" ? "dm" : "channel",
        })
      : null;
  const messagePerson = async (pubkey: string) => {
    const result = await act({ _tag: "startDm", people: [pubkey] });
    if (!result?.groupId) return;
    onOverviewChanged();
    void navigate({
      to: "/messaging/chat",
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
    const oldest = items.find((item) => item.kind === "message");
    if (!hasMore || loadingOlder || !oldest || oldest.kind !== "message") return;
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
    } else if (conversation._tag === "confidential") {
      input = {
        _tag: "sendConfidential",
        peer: conversation.peer,
        content: submit.content,
        clientOperationId: submit.clientOperationId,
      };
    } else if (thread && prompting) {
      input = {
        _tag: "threadAction",
        groupId: conversation.groupId,
        action: "send_prompt",
        text: submit.content,
      };
    } else {
      input = {
        _tag: "post",
        groupId: conversation.groupId,
        content: submit.content,
        clientOperationId: submit.clientOperationId,
        ...(submit.attachments.length > 0 ? { attachments: submit.attachments } : {}),
        ...(submit.mentions.length > 0 ? { mentions: submit.mentions } : {}),
        ...(rootId !== undefined ? { rootId } : {}),
        ...(rootId !== undefined && alsoToChannel ? { alsoToChannel: true } : {}),
      };
    }
    const ok = (await act(input)) !== null;
    if (ok && rootId === undefined) setEditing(null);
    return ok;
  };

  // Previews use their own runner: a failed one falls back to the card, with no error banner.
  const previewDownload = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging image preview",
    reportFailure: false,
  });
  const imagePreviews: TeamRelayImagePreviewSource = {
    cached: (attachment) => cachedTeamRelayImagePreview(`${environmentId}:${attachment.sha256}`),
    load: (attachment) =>
      loadTeamRelayImagePreview(
        `${environmentId}:${attachment.sha256}`,
        attachment,
        async ({ sha256 }) => {
          const result = await previewDownload({
            environmentId,
            input: { _tag: "download", sha256 },
          });
          return result._tag === "Success" ? (result.value.file ?? null) : null;
        },
      ),
  };

  const download = async (attachment: TeamRelayAttachment) => {
    const result = await act({ _tag: "download", sha256: attachment.sha256 });
    if (result?.file) saveBase64File(attachment.name, result.file.mime, result.file.dataBase64);
  };

  const closeThread = () => {
    setThreadRoot(null);
    setSourceShown(null);
    const invoker = threadInvoker.current;
    threadInvoker.current = null;
    requestAnimationFrame(() => invoker?.isConnected && invoker.focus());
  };

  const handlers: TeamRelayMessageHandlers = {
    messageLink: (message) => {
      const location = router.buildLocation({
        to: "/messaging/chat",
        search: { c: teamRelayConversationKey(conversation), m: message.id },
      });
      return new URL(router.history.createHref(location.publicHref), window.location.href).href;
    },
    onReply: (messageId, invoker) => {
      threadInvoker.current = invoker;
      setThreadRoot(messageId);
      setSourceShown(null);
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
    imagePreviews,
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
    onOpenThread: (botThreadId) =>
      void navigate({
        to: "/messaging/chat",
        search: { c: teamRelayConversationKey({ _tag: "group", groupId: botThreadId }) },
      }),
    invites: {
      onJoin: (message) => {
        if (groupId !== null)
          void refreshing({ _tag: "redeemThreadInvite", groupId, eventId: message.id });
      },
      onOpenShared: (sharedGroupId) =>
        void navigate({
          to: "/messaging/chat",
          search: { c: teamRelayConversationKey({ _tag: "group", groupId: sharedGroupId }) },
        }),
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
      if (item.kind === "message" && item.message.author === overview.me && !item.removed) {
        setEditing(item.message);
        return;
      }
    }
  };

  const requests = thread ? pendingRequests(items) : [];
  const writeWindows = activeWriteWindows(items, overview.me, Math.floor(presenceNow / 1000));

  const header = (
    <TeamRelayConversationHeader
      presence={live.data?.presence}
      overview={overview}
      conversation={conversation}
      channel={channel}
      title={title}
      level={level}
      pinned={pinned}
      busy={busy}
      canInterrupt={thread !== undefined && canThread("interrupt")}
      onInterrupt={() =>
        thread && void act({ _tag: "threadAction", groupId: thread.groupId, action: "interrupt" })
      }
      onJoin={() => channel && void refreshing({ _tag: "join", groupId: channel.groupId })}
      onSearch={onSearch}
      onDetails={() => setInfoOpen(true)}
      threadOpen={threadRoot !== null}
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
    setHoldRead(false);
    setBoundary(undefined);
    const cursor = nextReadCursor(items, holdRead ? undefined : channel?.readCursor);
    if (cursor) markRead(cursor);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape also works immediately after selecting a channel from the sidebar.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => escape(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <TeamRelayPeopleProvider
      environmentId={environmentId}
      overview={overview}
      live={live.data}
      now={presenceNow}
      onMessage={(person) => void messagePerson(person)}
    >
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
          {children}
          {threadDeleted ? (
            <p
              className="border-b bg-muted/40 px-3 py-1.5 text-messaging-muted text-xs @md/pane:px-5"
              role="status"
            >
              {gt`The owner deleted this thread. Its history stays in your org's records.`}
            </p>
          ) : hostOffline ? (
            <p
              className="border-b bg-warning-surface px-3 py-1.5 text-xs @md/pane:px-5"
              role="status"
            >
              {gt`The owner's copy of The Hub is offline. You can read and comment; messaging the agent, Stop and approvals wait until it's back.`}
            </p>
          ) : null}
          <section
            aria-label={title}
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
                    canEdit={
                      channel !== undefined && member && !archived && channel.kind !== "t3_thread"
                    }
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
            />
            {requests.length > 0 && canThread("answer_approval") ? (
              <div className="grid gap-1 border-t px-3 py-2 @md/pane:px-5">
                {requests.map((request) => (
                  <div
                    key={request.requestId}
                    className="flex flex-wrap items-center gap-2 text-sm"
                  >
                    <span className="flex-1">{gt`The agent is waiting for approval (${{ kind: request.kind }}).`}</span>
                    {(["accept", "decline"] as const).map((decision) => (
                      <Button
                        key={decision}
                        size="xs"
                        variant={decision === "accept" ? "default" : "outline"}
                        disabled={busy}
                        onClick={() =>
                          void act({
                            _tag: "threadAction",
                            groupId: thread!.groupId,
                            action: "answer_approval",
                            requestId: request.requestId,
                            decision,
                          })
                        }
                      >
                        {decision === "accept" ? gt`Approve` : gt`Decline`}
                      </Button>
                    ))}
                  </div>
                ))}
              </div>
            ) : null}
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
                        onClick={() => void refreshing({ _tag: "join", groupId: channel.groupId })}
                      >
                        <T context="join a chat channel">Join</T>
                      </Button>
                    ) : null}
                  </div>
                ) : !canPost ? (
                  <p className="text-messaging-muted text-xs">{gt`Your level lets you read this thread only.`}</p>
                ) : (
                  <div className="relative">
                    <TeamRelayTypingIndicator live={live.data} overview={overview} />
                    <TeamRelayComposer
                      key={editing?.id ?? "new"}
                      onTyping={editing === null && !promptMode ? onTyping : undefined}
                      banner={
                        editing !== null ? (
                          <div className="flex px-2 items-center gap-2 text-messaging-muted text-xs">
                            <T>
                              Editing a message. Others see it marked edited; the original is kept.
                            </T>
                            <Button size="xs" variant="ghost" onClick={() => setEditing(null)}>
                              <T>Cancel</T>
                            </Button>
                          </div>
                        ) : null
                      }
                      drafts={drafts}
                      draftKey={
                        editing
                          ? null
                          : JSON.stringify([
                              environmentId,
                              overview.me,
                              teamRelayConversationKey(conversation),
                            ])
                      }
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
                      label={
                        prompting
                          ? gt`Prompt for the agent`
                          : gt`Message ${{ channel: channelLabel }}`
                      }
                      placeholder={
                        confidential
                          ? gt`Confidential message`
                          : prompting
                            ? gt`Ask the agent…`
                            : gt`Message ${{ channel: channelLabel }}`
                      }
                      submitLabel={editing !== null ? gt`Save` : gt`Send`}
                      allowAttachments={plain && editing === null}
                      allowMentions={plain && !prompting && editing === null}
                      busy={busy}
                      onSubmit={(submit) => send(submit)}
                      onEditLast={plain ? editLast : undefined}
                      onEscape={editing !== null ? () => setEditing(null) : undefined}
                      invite={editing === null ? invite : undefined}
                      extra={
                        thread &&
                        level !== null &&
                        !threadDeleted &&
                        teamRelayThreadActionAllowed(level, "send_prompt") ? (
                          <Button
                            type="button"
                            size="sm"
                            disabled={hostOffline}
                            title={
                              hostOffline ? gt`The owner's copy of The Hub is offline.` : undefined
                            }
                            variant={prompting ? "default" : "outline"}
                            aria-pressed={prompting}
                            onClick={() => setPromptMode(!prompting)}
                          >
                            {prompting ? gt`Prompt` : gt`Comment`}
                          </Button>
                        ) : null
                      }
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
        </div>
        {threadRoot !== null && groupId !== null ? (
          <TeamRelayThreadDrawer
            key={threadRoot}
            drafts={drafts}
            environmentId={environmentId}
            overview={overview}
            groupId={groupId}
            channelName={channelLabel}
            members={channel?.members ?? []}
            highlightedId={jump?.messageId}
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
            onInvite={
              invite && !confidential ? () => setInviting({ rootId: threadRoot }) : undefined
            }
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
        {forwarding !== null && groupId !== null ? (
          <TeamRelayForwardDialog
            environmentId={environmentId}
            overview={overview}
            sourceGroupId={groupId}
            message={forwarding}
            onClose={() => setForwarding(null)}
          />
        ) : null}
        <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>Remove this message?</T>
              </AlertDialogTitle>
              <AlertDialogDescription>
                <T>
                  It disappears for everyone else. Messages are kept forever, so your org keeps the
                  original for its records.
                </T>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                variant="destructive"
                onClick={() => {
                  const message = removing;
                  setRemoving(null);
                  if (message && groupId !== null)
                    void act({ _tag: "delete", groupId, eventId: message.id });
                }}
              >
                <T context="verb, remove a message from view">Remove</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </div>
    </TeamRelayPeopleProvider>
  );
}
