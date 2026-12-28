import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import {
  teamRelayConversationKey,
  type TeamRelayChatChannel,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { type TeamRelayThreadShareLevel } from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages } from "gt-react";
import { ArchiveIcon, HashIcon, InfoIcon, LockIcon, PinIcon, SearchIcon } from "lucide-react";

import { SHARE_LEVEL_LABELS } from "../settings/teamRelayCommon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { MessagingHeader } from "./MessagingHeader";
import { MessagingNotifyMenu } from "./MessagingNotifyMenu";
import { TeamRelayAvatar, TeamRelayAvatarStack, TeamRelayGroupAvatar } from "./TeamRelayAvatar";
import { presenceOf } from "./teamRelayAvatar.logic";
import { TeamRelayPersonPopover } from "./TeamRelayProfile";
import { usePresenceClock } from "./TeamRelayPresence";
import { displayName, type TeamRelayMessageItem } from "./teamRelayChat.logic";

/** The open conversation's title bar: who or what it is, and its tools on the right. */
export function TeamRelayConversationHeader({
  overview,
  conversation,
  channel,
  title,
  level,
  pinned,
  busy,
  canInterrupt,
  onInterrupt,
  onJoin,
  onSearch,
  onDetails,
  threadOpen,
  presence,
}: {
  /** Live statuses from the conversation's subscription. */
  readonly presence?: TeamRelayLiveState["presence"];
  readonly overview: TeamRelayChatOverview;
  readonly conversation: TeamRelayConversation;
  readonly channel: TeamRelayChatChannel | undefined;
  readonly title: string;
  readonly level: TeamRelayThreadShareLevel | null;
  readonly pinned: ReadonlyArray<TeamRelayMessageItem>;
  readonly busy: boolean;
  readonly canInterrupt: boolean;
  readonly onInterrupt: () => void;
  readonly onJoin: () => void;
  readonly onSearch: () => void;
  readonly onDetails: () => void;
  /** A thread pane sits to the right, so it owns the window's trailing edge. */
  readonly threadOpen: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const now = usePresenceClock();
  const confidential = conversation._tag === "confidential";
  const others = confidential
    ? [conversation.peer]
    : (channel?.members ?? []).filter((member) => member !== overview.me);
  const isDm = confidential || channel?.kind === "dm";
  const archived = channel?.archived === true;
  const memberCount = channel?.members.length ?? 0;

  const icon = confidential ? (
    <span className="relative inline-flex">
      <TeamRelayAvatar pubkey={conversation.peer} people={overview.people} size={24} />
      <LockIcon
        aria-hidden
        className="absolute -right-1 -bottom-1 size-3 rounded-full bg-background p-px"
      />
    </span>
  ) : isDm && others.length === 1 ? (
    <TeamRelayPersonPopover
      pubkey={others[0]!}
      overview={overview}
      presence={presenceOf(others[0]!, overview.people, presence, now)}
      trigger={
        <TeamRelayAvatar
          pubkey={others[0]!}
          people={overview.people}
          size={24}
          presence={presenceOf(others[0]!, overview.people, presence, now)}
        />
      }
    />
  ) : isDm && others.length > 1 ? (
    <TeamRelayGroupAvatar pubkeys={others} people={overview.people} size={24} overflow />
  ) : channel?.kind === "private" ? (
    <LockIcon aria-hidden className="size-4 shrink-0 text-messaging-muted" />
  ) : (
    <HashIcon aria-hidden className="size-4 shrink-0 text-messaging-muted" />
  );

  return (
    <MessagingHeader title={title} icon={icon} trailingEdge={!threadOpen}>
      {confidential ? (
        <Badge variant="outline" className="hidden @md/messaging:inline-flex">
          <T>End-to-end encrypted</T>
        </Badge>
      ) : null}
      {archived ? (
        <Badge variant="outline">
          <ArchiveIcon aria-hidden />
          <T context="channel state">Archived</T>
        </Badge>
      ) : null}
      {level ? <Badge variant="outline">{messages(SHARE_LEVEL_LABELS[level])}</Badge> : null}
      {channel?.about ? (
        <span className="hidden min-w-0 truncate border-border border-s ps-2 text-messaging-muted text-sm @2xl/messaging:inline">
          {channel.about}
        </span>
      ) : null}
      <div className="flex-1" />
      {canInterrupt ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={onInterrupt}>
          <T context="stop the running agent">Stop</T>
        </Button>
      ) : null}
      {channel && channel.kind === "public" && !channel.member && !archived ? (
        <Button size="sm" disabled={busy} onClick={onJoin}>
          <T context="join a chat channel">Join</T>
        </Button>
      ) : null}
      {channel && channel.kind !== "t3_thread" && (channel.kind !== "dm" || others.length > 1) ? (
        <Button
          size="sm"
          variant="outline"
          className="hidden @md/messaging:inline-flex"
          aria-label={gt`${{ count: memberCount }} members`}
          onClick={onDetails}
        >
          <TeamRelayAvatarStack pubkeys={channel.members} people={overview.people} size={20} />
          <span aria-hidden className="tabular-nums">
            {memberCount}
          </span>
        </Button>
      ) : null}
      {confidential || channel?.member === true ? (
        <MessagingNotifyMenu
          conversationKey={teamRelayConversationKey(conversation)}
          kind={confidential ? "confidential" : (channel?.kind ?? "public")}
        />
      ) : null}
      {!confidential ? (
        <Button size="icon-sm" variant="ghost" aria-label={gt`Search Messaging`} onClick={onSearch}>
          <SearchIcon />
        </Button>
      ) : null}
      {channel && channel.kind !== "t3_thread" && (channel.pins?.length ?? 0) > 0 ? (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                size="sm"
                variant="ghost"
                aria-label={gt`Pinned messages (${{ count: channel.pins?.length ?? 0 }})`}
              />
            }
          >
            <PinIcon />
            <span aria-hidden className="text-messaging-muted text-xs tabular-nums">
              {channel.pins?.length ?? 0}
            </span>
          </PopoverTrigger>
          <PopoverPopup align="end" className="w-80">
            <div className="grid gap-2">
              <p className="font-medium text-sm">
                <T>Pinned messages</T>
              </p>
              {pinned.length === 0 ? (
                <p className="text-messaging-muted text-xs">
                  {gt`The pinned messages aren't loaded yet. Scroll back to find them.`}
                </p>
              ) : (
                pinned.map((item) => (
                  <div key={item.id} className="flex gap-2 rounded-md border px-2 py-1.5">
                    <TeamRelayAvatar
                      pubkey={item.message.author}
                      people={overview.people}
                      size={20}
                      className="mt-0.5"
                    />
                    <div className="grid min-w-0 gap-0.5">
                      <span className="font-semibold text-xs">
                        {displayName(item.message.author, overview.people)}
                      </span>
                      <span className="line-clamp-3 text-sm">
                        {item.removed ? gt`This message was removed.` : item.message.content}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
      {channel ? (
        <Button size="icon-sm" variant="ghost" aria-label={gt`Channel details`} onClick={onDetails}>
          <InfoIcon />
        </Button>
      ) : null}
    </MessagingHeader>
  );
}
