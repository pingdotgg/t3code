import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import {
  nextTypingExpiry,
  typingPeople,
  type ReadReceiptSummary,
} from "@t3tools/client-runtime/state/team-relay-presence";
import type { TeamRelayChatOverview, TeamRelayPresenceStatus } from "@t3tools/contracts";
import { T, part, plural, useGT, useLocale } from "gt-react";
import { useEffect, useState, type ReactElement } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { TeamRelayAvatar } from "./TeamRelayAvatar";
import { displayName } from "./teamRelayChat.logic";
import { personOf } from "./teamRelayAvatar.logic";

/** The clock for lapsing presence: re-read every 30 s, a fifth of a status's lifetime. */
export function usePresenceClock() {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Statuses lapse on this device's clock, so the view re-reads it.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function usePresenceLabel() {
  const gt = useGT();
  return (status: TeamRelayPresenceStatus) =>
    status === "online"
      ? gt({ context: "presence status" })`Active`
      : status === "away"
        ? gt({ context: "presence status" })`Away`
        : status === "dnd"
          ? gt`Do Not Disturb`
          : gt({ context: "presence status" })`Offline`;
}

/** "Bryant is typing…" above the composer; nothing when nobody is. */
export function TeamRelayTypingIndicator({
  live,
  overview,
}: {
  readonly live: TeamRelayLiveState | null;
  readonly overview: TeamRelayChatOverview;
}) {
  const gt = useGT();
  const [now, setNow] = useState(() => Date.now());
  const next = nextTypingExpiry(live?.typing, now);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Each typer lapses six seconds after their last keystroke arrived.
  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next]);
  const typers = typingPeople(live?.typing, overview.people, overview.me, now);
  const name = (index: number) => displayName(typers[index]!, overview.people);
  const text =
    typers.length === 0
      ? ""
      : typers.length === 1
        ? gt`${{ name: name(0) }} is typing…`
        : typers.length === 2
          ? gt`${{ first: name(0) }} and ${{ second: name(1) }} are typing…`
          : gt`${plural(
              { count: typers.length },
              {
                one: part`${{ count: typers.length }} person is typing…`,
                other: part`${{ count: typers.length }} people are typing…`,
              },
            )}`;
  return (
    <p
      aria-live="polite"
      data-messaging-typing=""
      className="pointer-events-none absolute inset-x-0 bottom-full truncate px-2 pb-0.5 text-messaging-muted text-xs"
    >
      {text}
    </p>
  );
}

/** "Seen 3:04 PM" or "Seen by 3", with who in a tooltip, under this person's last message. */
export function TeamRelayReadReceiptLine({
  summary,
  overview,
}: {
  readonly summary: ReadReceiptSummary;
  readonly overview: TeamRelayChatOverview;
}) {
  const gt = useGT();
  const locale = useLocale();
  // Matches the times on messages: the host's regional format.
  const time = new Date(summary.seenAt * 1000).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  const names = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    summary.seenBy.map((key) => displayName(key, overview.people)),
  );
  const count = summary.seenBy.length;
  const label = summary.everyone
    ? gt`Seen ${{ time }}`
    : gt`Seen by ${plural(
        { count },
        { one: part`${{ count }} person`, other: part`${{ count }} people` },
      )}`;
  return (
    <div
      data-messaging-receipt=""
      className="flex justify-end px-3 pb-1 text-2xs text-messaging-muted @md/pane:px-5"
    >
      <Tooltip>
        <TooltipTrigger render={<span tabIndex={0} aria-label={`${label}: ${names}`} />}>
          {label}
        </TooltipTrigger>
        <TooltipPopup>{names}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

/**
 * A person's card when their name or avatar is clicked: who they are, whether they're around,
 * and a way to message them. Org details from TruSphere land here once it can serve them.
 */
export function TeamRelayPersonPopover({
  pubkey,
  overview,
  presence,
  trigger,
  onMessage,
}: {
  readonly pubkey: string;
  readonly overview: TeamRelayChatOverview;
  readonly presence: TeamRelayPresenceStatus;
  readonly trigger: ReactElement;
  readonly onMessage?: ((pubkey: string) => void) | undefined;
}) {
  const gt = useGT();
  const presenceLabel = usePresenceLabel();
  const name = displayName(pubkey, overview.people);
  const person = personOf(pubkey, overview.people);
  const me = (person?.sameAs ?? pubkey) === overview.me;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={gt`Profile of ${{ name }}`}
            className="cursor-pointer rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        {trigger}
      </PopoverTrigger>
      <PopoverPopup align="start" className="w-72">
        <div className="flex items-center gap-3" data-messaging-profile="">
          <TeamRelayAvatar pubkey={pubkey} people={overview.people} size={36} presence={presence} />
          <div className="grid min-w-0 gap-0.5">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-semibold text-base">{name}</span>
              {person?.bot ? (
                <Badge variant="outline" size="sm">
                  <T context="noun, an AI bot">Bot</T>
                </Badge>
              ) : null}
            </span>
            <span className="text-messaging-muted text-sm">{presenceLabel(presence)}</span>
          </div>
        </div>
        {onMessage && !me ? (
          <Button
            className="mt-3 w-full"
            size="sm"
            variant="outline"
            onClick={() => onMessage(pubkey)}
          >
            {gt({ context: "verb, start a direct message" })`Message`}
          </Button>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
