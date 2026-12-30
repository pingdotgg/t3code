import type {
  TeamRelayChatMessage,
  TeamRelayChatPerson,
  TeamRelayReaction,
} from "@t3tools/contracts/teamRelayChat";
import { useGT } from "gt-react";
import { useId } from "react";

import { PingEmojiGlyph } from "./ping/PingEmojiAdminImages";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TeamRelayAvatarStack } from "./TeamRelayAvatar";
import { TeamRelayReactionPicker } from "./TeamRelayReactionPicker";
import { displayName } from "./teamRelayChat.logic";

/** Message text: 15px with Slack's 1.45 leading, shared by the author line and the body. */
export const RELAY_MESSAGE_TEXT = "text-relay";

const formatTime = (date: Date) =>
  date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function sameDay(a: Date, b: Date) {
  return a.toDateString() === b.toDateString();
}

export function TeamRelayReactions({
  reactions,
  people,
  canReact,
  busy,
  onToggle,
  onAdd,
}: {
  readonly reactions: ReadonlyArray<TeamRelayReaction>;
  readonly people: ReadonlyArray<TeamRelayChatPerson>;
  readonly canReact: boolean;
  readonly busy: boolean;
  readonly onToggle: (reaction: TeamRelayReaction) => void;
  readonly onAdd: (emoji: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {reactions.map((reaction) => {
        const mine = reaction.myEventId !== undefined;
        const names = reaction.authors?.map((key) => displayName(key, people)) ?? [];
        return (
          <SharedTooltipTrigger
            key={reaction.emoji}
            variant="inverted"
            align="start"
            label={
              names.length > 0
                ? gt`${{ names: names.join(", ") }} reacted with ${{ emoji: reaction.emoji }}`
                : reaction.emoji
            }
            render={
              <button
                type="button"
                aria-pressed={mine}
                disabled={!canReact || busy}
                aria-label={gt`${{ emoji: reaction.emoji }} ${{ count: reaction.count }}`}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-full border ps-1.5 pe-2 font-medium text-xs tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default",
                  mine
                    ? "border-info/60 bg-info/10 font-semibold text-info-foreground"
                    : "border-border bg-messaging-elevated text-foreground enabled:hover:border-input",
                )}
                onClick={() => onToggle(reaction)}
              >
                <span aria-hidden className="text-base leading-none">
                  <PingEmojiGlyph text={reaction.emoji} />
                </span>
                <span aria-hidden>{reaction.count}</span>
              </button>
            }
          />
        );
      })}
      {canReact ? <TeamRelayReactionPicker variant="pill" disabled={busy} onPick={onAdd} /> : null}
    </div>
  );
}

/** "N replies" under a thread's first message: who answered, how many, and when last. */
export function TeamRelayThreadSummary({
  replyCount,
  today,
  recentReplies,
  people,
  onOpen,
}: {
  readonly replyCount: number;
  readonly today: Date;
  readonly recentReplies: ReadonlyArray<TeamRelayChatMessage> | undefined;
  readonly people: ReadonlyArray<TeamRelayChatPerson>;
  readonly onOpen: (invoker: HTMLElement) => void;
}) {
  const gt = useGT();
  const timeId = useId();
  const last = recentReplies?.at(-1);
  const lastAt = last ? new Date(last.createdAt * 1000) : null;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const lastLabel = !lastAt
    ? null
    : sameDay(lastAt, today)
      ? gt`Last reply today at ${{ time: formatTime(lastAt) }}`
      : sameDay(lastAt, yesterday)
        ? gt`Last reply yesterday at ${{ time: formatTime(lastAt) }}`
        : gt`Last reply ${{ date: lastAt.toLocaleDateString(undefined, { dateStyle: "medium" }) }}`;
  return (
    <div className="group/summary relative -ms-1 mt-1 flex h-8 w-full max-w-md items-center gap-2 rounded-md border border-transparent px-1 has-[button:hover]:border-border has-[button:hover]:bg-messaging-elevated has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-ring has-[button:focus-visible]:ring-inset">
      <button
        type="button"
        aria-describedby={lastLabel ? timeId : undefined}
        className="flex shrink-0 items-center gap-2 text-start outline-none after:absolute after:inset-0 after:rounded-md"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        {recentReplies && recentReplies.length > 0 ? (
          <TeamRelayAvatarStack
            pubkeys={recentReplies.map((reply) => reply.author).toReversed()}
            people={people}
            size={24}
          />
        ) : null}
        <span className="font-semibold text-info-foreground text-sm group-has-[button:hover]/summary:underline">
          {replyCount === 1 ? gt`1 reply` : gt`${{ count: replyCount }} replies`}
        </span>
      </button>
      {lastLabel && lastAt ? (
        <time
          id={timeId}
          dateTime={lastAt.toISOString()}
          className="pointer-events-none min-w-0 truncate text-messaging-muted text-xs"
        >
          {lastLabel}
        </time>
      ) : null}
    </div>
  );
}
