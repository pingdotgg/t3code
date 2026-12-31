import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  teamRelayConversationKey,
  type TeamRelayChatChannel,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  HashIcon,
  InfoIcon,
  LockIcon,
  PinIcon,
  SearchIcon,
  ScrollTextIcon,
} from "lucide-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { MessagingHeader } from "./MessagingHeader";
import { MessagingNotifyMenu } from "./MessagingNotifyMenu";
import { PingHuddleButton } from "./ping/PingHuddleButton";
import { TeamRelayAvatar, TeamRelayAvatarStack, TeamRelayGroupAvatar } from "./TeamRelayAvatar";
import { presenceOf } from "./teamRelayAvatar.logic";
import { TeamRelayPersonPopover } from "./TeamRelayProfile";
import { usePresenceClock } from "./TeamRelayPresence";
import { displayName, type TeamRelayMessageItem } from "./teamRelayChat.logic";
import { usePingMute } from "./usePingSidebar";

/** The open conversation's title bar: who or what it is, and its tools on the right. */
export function TeamRelayConversationHeader({
  environmentId,
  overview,
  conversation,
  channel,
  title,
  pinned,
  busy,
  onJoin,
  onSearch,
  onDetails,
  onSummarize,
  threadOpen,
  presence,
  hidePinsButton = false,
}: {
  /** Live statuses from the conversation's subscription. */
  readonly presence?: TeamRelayLiveState["presence"];
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly conversation: TeamRelayConversation;
  readonly channel: TeamRelayChatChannel | undefined;
  readonly title: string;
  readonly pinned: ReadonlyArray<TeamRelayMessageItem>;
  readonly busy: boolean;
  readonly onJoin: () => void;
  readonly onSearch: () => void;
  readonly onDetails: () => void;
  /** Opens a summary of the conversation; undefined where summaries are off. */
  readonly onSummarize?: (() => void) | undefined;
  /** A thread pane sits to the right, so it owns the window's trailing edge. */
  readonly threadOpen: boolean;
  /** When Ping files tabs are enabled, Pins live in the conversation tab bar instead. */
  readonly hidePinsButton?: boolean;
}) {
  const gt = useGT();
  const now = usePresenceClock();
  const conversationKey = teamRelayConversationKey(conversation);
  const mute = usePingMute(environmentId, conversationKey);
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
      {channel?.about ? (
        <span className="hidden min-w-0 truncate border-border border-s ps-2 text-messaging-muted text-sm @2xl/messaging:inline">
          {channel.about}
        </span>
      ) : null}
      <div className="flex-1" />
      {channel && channel.kind === "public" && !channel.member && !archived ? (
        <Button size="sm" disabled={busy} onClick={onJoin}>
          <T context="join a chat channel">Join</T>
        </Button>
      ) : null}
      <PingHuddleButton channel={channel} people={overview.people} />
      {channel && (channel.kind !== "dm" || others.length > 1) ? (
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
          {...mute}
          conversationKey={conversationKey}
          kind={confidential ? "confidential" : (channel?.kind ?? "public")}
        />
      ) : null}
      {!confidential ? (
        <Button size="icon-sm" variant="ghost" aria-label={gt`Search Ping`} onClick={onSearch}>
          <SearchIcon />
        </Button>
      ) : null}
      {onSummarize ? (
        <Button size="icon-sm" variant="ghost" aria-label={gt`Summarize`} onClick={onSummarize}>
          <ScrollTextIcon />
        </Button>
      ) : null}
      {!hidePinsButton && channel && (channel.pins?.length ?? 0) > 0 ? (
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
