import { teamRelayConversationKey, type EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { SquarePenIcon } from "lucide-react";

import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { COMMS_TAB_PATHS } from "../comms/comms.logic";
import { useCommsTabs } from "../comms/useCommsTabs";
import { openTargetBeside } from "../split/openInSplit";
import { MessagingSignInPrompt } from "../teamRelay/MessagingSignInPrompt";
import { openMessagingDialog, type MessagingDialog } from "../teamRelay/messagingDialog";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { channelTitle, displayName, parseConversationKey } from "../teamRelay/teamRelayChat.logic";
import { TeamRelayConversationList } from "../teamRelay/TeamRelayConversationList";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { SidebarSearchRow } from "./SidebarSearchRow";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const CHAT_PATH = COMMS_TAB_PATHS.chat;

/**
 * Zone 3 search and action row for Messaging mode: live-filters Zone 4 conversations and opens
 * full-text search on Enter, beside New message. Browsing lives on the Channels section's "+".
 */
export function SidebarMessagingHeader({
  searchQuery,
  onSearchQueryChange,
  onNavigate,
}: {
  readonly searchQuery: string;
  readonly onSearchQueryChange: (value: string) => void;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const environmentId = useTeamRelayChatEnvironmentId();
  const { status } = useCommsTabs(environmentId);
  const connected = environmentId !== null && status?.state === "connected";
  const signedOut =
    environmentId === null || status?.state === "unbound" || status?.state === "not-configured";
  const overview = useEnvironmentQuery(
    connected ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
    messages,
  );
  const onChat = pathname === CHAT_PATH;

  const openDialog = (
    dialog: Exclude<MessagingDialog, null>,
    options?: { readonly initialQuery?: string },
  ) => {
    if (!onChat) void navigate({ to: CHAT_PATH });
    onNavigate();
    openMessagingDialog(dialog, options);
  };

  const handleEnter = (splitPosition?: "right" | "bottom") => {
    const trimmed = searchQuery.trim();
    if (!connected || trimmed === "") return;
    const data = overview.data;
    if (data !== null) {
      const needle = trimmed.toLowerCase();
      const matchedChannel = data.channels.find(
        (channel) =>
          channel.member &&
          !channel.archived &&
          channelTitle(channel, data).toLowerCase().includes(needle),
      );
      if (matchedChannel) {
        const conversationKey = teamRelayConversationKey({
          _tag: "group",
          groupId: matchedChannel.groupId,
        });
        onNavigate();
        if (splitPosition) {
          openTargetBeside(
            { kind: "messaging-chat", environmentId, conversationKey },
            { position: splitPosition, title: channelTitle(matchedChannel, data) },
          );
          return;
        }
        void navigate({
          to: CHAT_PATH,
          search: { c: conversationKey },
        });
        return;
      }
      const matchedPeer = data.confidentialPeers.find((peer) =>
        displayName(peer.peer, data.people).toLowerCase().includes(needle),
      );
      if (matchedPeer) {
        const conversationKey = teamRelayConversationKey({
          _tag: "confidential",
          peer: matchedPeer.peer,
        });
        onNavigate();
        if (splitPosition) {
          openTargetBeside(
            { kind: "messaging-chat", environmentId, conversationKey },
            { position: splitPosition, title: displayName(matchedPeer.peer, data.people) },
          );
          return;
        }
        void navigate({
          to: CHAT_PATH,
          search: { c: conversationKey },
        });
        return;
      }
    }
    openDialog("search", { initialQuery: trimmed });
  };

  // Nothing to search or compose until sign-in; the list below says so instead.
  if (signedOut) return null;

  return (
    <SidebarSearchRow
      value={searchQuery}
      onChange={onSearchQueryChange}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          handleEnter(event.altKey ? (event.shiftKey ? "bottom" : "right") : undefined);
        }
      }}
      placeholder={gt({ context: "search messaging placeholder" })`Search messaging`}
      ariaLabel={gt`Search messaging`}
      clearAriaLabel={gt`Clear messaging search`}
      actions={
        <SidebarHeaderIconButton
          label={gt`New message`}
          disabled={!connected}
          onClick={() => openDialog("dm")}
        >
          <SquarePenIcon />
        </SidebarHeaderIconButton>
      }
    />
  );
}

/**
 * Zone 4 scrolling list in Messaging mode: channels, DMs, shared threads and confidential peers,
 * plus inline loading skeletons and signed-out/unreachable status cards. Manage lives in Zone 5.
 */
export function SidebarMessagingNav({
  searchQuery = "",
  onNavigate,
}: {
  readonly searchQuery?: string;
  readonly onNavigate: () => void;
}) {
  const environmentId = useTeamRelayChatEnvironmentId();
  const messages = useMessages();
  const statusQuery = useEnvironmentQuery(
    environmentId === null ? null : teamRelayEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const { status, statusSettled } = useCommsTabs(environmentId);
  const pathname = useLocation({ select: (location) => location.pathname });
  const gt = useGT();

  if (environmentId === null || status?.state === "unbound" || status?.state === "not-configured") {
    return <MessagingSignInPrompt variant="status" className="mx-0" onNavigate={onNavigate} />;
  }

  if (!statusSettled && status === null) {
    return <SidebarMessagingSkeleton />;
  }

  if (status?.state === "unreachable") {
    return (
      <div className="flex flex-col gap-2 rounded-md border border-sidebar-border/60 p-3 text-sidebar-muted-foreground text-xs">
        <p>{gt`Couldn't reach your org's Messaging server.`}</p>
        <div>
          <Button size="xs" variant="outline" onClick={() => statusQuery.refresh()}>
            <T>Retry</T>
          </Button>
        </div>
      </div>
    );
  }

  if (status?.state === "connected") {
    return (
      <SidebarConversations
        environmentId={environmentId}
        onChat={pathname === CHAT_PATH}
        searchQuery={searchQuery}
        onNavigate={onNavigate}
      />
    );
  }

  return null;
}

function SidebarMessagingSkeleton() {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={gt`Loading conversations`}
      className="flex flex-col gap-4"
    >
      <div className="grid gap-1">
        <Skeleton className="mx-2 mb-1 h-3 w-16" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
      <div className="grid gap-1">
        <Skeleton className="mx-2 mb-1 h-3 w-24" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    </div>
  );
}

function SidebarConversations({
  environmentId,
  onChat,
  searchQuery,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly onChat: boolean;
  readonly searchQuery: string;
  readonly onNavigate: () => void;
}) {
  const messages = useMessages();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { readonly c?: string };
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
    messages,
  );
  if (overview.data === null) {
    return overview.isPending ? <SidebarMessagingSkeleton /> : null;
  }
  const selected = onChat ? parseConversationKey(search.c) : null;

  const openDialog = (
    dialog: Exclude<MessagingDialog, null>,
    options?: { readonly initialQuery?: string },
  ) => {
    // The dialogs live on the chat page; open it first when another Messaging page is showing.
    if (!onChat) void navigate({ to: CHAT_PATH });
    onNavigate();
    openMessagingDialog(dialog, options);
  };
  return (
    <TeamRelayConversationList
      environmentId={environmentId}
      overview={overview.data}
      selected={selected}
      searchQuery={searchQuery}
      onSelect={onNavigate}
      onDialog={openDialog}
    />
  );
}
