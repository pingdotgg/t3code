import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import {
  nextTypingExpiry,
  typingPeople,
  type ReadReceiptSummary,
} from "@t3tools/client-runtime/state/team-relay-presence";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { part, plural, useGT, useLocale } from "gt-react";
import { CheckCheckIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { displayName } from "./teamRelayChat.logic";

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

/**
 * "Seen 3:04 PM" or "Seen by 3", with who in a tooltip. It sits inside this person's last
 * message, under its text, so it reads with the message rather than at the pane's far edge.
 */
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
    <div data-messaging-receipt="" className="mt-0.5 flex text-2xs text-messaging-muted">
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              tabIndex={0}
              aria-label={`${label}: ${names}`}
              className="inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
        >
          <CheckCheckIcon aria-hidden className="size-3 shrink-0" />
          {label}
        </TooltipTrigger>
        <TooltipPopup>{names}</TooltipPopup>
      </Tooltip>
    </div>
  );
}
