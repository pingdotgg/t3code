import type { TeamRelayChatOverview, TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { Checkbox } from "../ui/checkbox";
import { ScrollArea } from "../ui/scroll-area";
import { TeamRelayAvatar } from "./TeamRelayAvatar";
import { sharedChannelCount } from "./teamRelayPeoplePicker.logic";

/**
 * People and bots to pick, each with the avatar used everywhere else in Messaging, their name
 * and a meta line. Lists in Messaging dialogs share `max-h-80`, which ends partway through a
 * row inside the scroll fade, so the list reads as scrollable without a hard cut through text.
 */
export function TeamRelayPeoplePicker({
  overview,
  candidates,
  selected,
  onChange,
  full = false,
  label,
}: {
  readonly overview: TeamRelayChatOverview;
  readonly candidates: ReadonlyArray<TeamRelayChatPerson>;
  readonly selected: ReadonlyArray<string>;
  readonly onChange: (next: ReadonlyArray<string>) => void;
  /** No more seats: unpicked rows are disabled. */
  readonly full?: boolean;
  readonly label: string;
}) {
  const gt = useGT();
  if (candidates.length === 0) {
    return (
      <p className="rounded-lg border px-3 py-3 text-messaging-muted text-sm">
        {gt`No one matches.`}
      </p>
    );
  }
  const rows = (
    <div role="group" aria-label={label} className="grid gap-0.5 p-1">
      {candidates.map((person) => {
        const checked = selected.includes(person.pubkey);
        const disabled = full && !checked;
        const shared = sharedChannelCount(overview, person.pubkey);
        const meta = person.bot
          ? gt`Bot`
          : disabled
            ? gt`DM is full`
            : shared === 0
              ? null
              : shared === 1
                ? gt`In 1 of your channels`
                : gt`In ${{ count: shared }} of your channels`;
        return (
          <label
            key={person.pubkey}
            data-person-option
            className={cn(
              "flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-accent",
              checked && "bg-accent/60",
              disabled && "cursor-not-allowed opacity-60 hover:bg-transparent",
            )}
          >
            <TeamRelayAvatar
              pubkey={person.pubkey}
              people={overview.people}
              size={24}
              surface="elevated"
            />
            <span className="grid min-w-0 flex-1">
              <span className="truncate font-medium text-foreground text-sm">
                {person.displayName}
              </span>
              {meta ? <span className="truncate text-messaging-muted text-xs">{meta}</span> : null}
            </span>
            <Checkbox
              checked={checked}
              disabled={disabled}
              onCheckedChange={(next) =>
                onChange(
                  next === true
                    ? [...selected, person.pubkey]
                    : selected.filter((key) => key !== person.pubkey),
                )
              }
            />
          </label>
        );
      })}
    </div>
  );
  return (
    <div className="overflow-hidden rounded-lg border">
      <ScrollArea scrollFade className="max-h-80">
        {rows}
      </ScrollArea>
    </div>
  );
}
