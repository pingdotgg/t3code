import { useAtomValue } from "@effect/atom-react";
import {
  presenceInitials,
  presenceLabel,
  presenceSummary,
} from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import type { CabriCodePresenceParticipant } from "@t3tools/contracts/cabricodeCloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";

import { threadParticipantsAtom } from "~/cloud/cabricodeMultiplayer";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const SHOWN = 3;
const NOBODY: ReadonlyArray<CabriCodePresenceParticipant> = [];

/** The teammates who have this thread open. While it is mounted, they see this person too. */
export function CabriCodeThreadPresenceBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const participants = AsyncResult.getOrElse(
    useAtomValue(threadParticipantsAtom(threadRef)),
    () => NOBODY,
  );
  if (participants.length === 0) return null;
  const typing = participants.filter(({ state }) => state === "typing");
  return (
    <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground text-xs">
      <SharedTooltipTrigger
        render={<ul aria-label={gt`People in this thread`} className="flex items-center gap-0.5" />}
        label={
          <ul>
            {participants.map((participant) => (
              <li key={participant.userId}>{presenceLabel(participant, m)}</li>
            ))}
          </ul>
        }
      >
        {participants.slice(0, SHOWN).map((participant) => (
          <li
            key={participant.userId}
            className={cn(
              "flex size-5 items-center justify-center rounded-full border bg-muted font-medium text-3xs text-foreground",
              participant.state === "typing" && "bg-primary text-primary-foreground",
              participant.state === "idle" && "opacity-60",
            )}
          >
            <span aria-hidden>{presenceInitials(participant.displayName)}</span>
            <span className="sr-only">{presenceLabel(participant, m)}</span>
          </li>
        ))}
        {participants.length > SHOWN ? (
          <li className="flex size-5 items-center justify-center rounded-full border bg-muted font-medium text-3xs">
            {`+${participants.length - SHOWN}`}
          </li>
        ) : null}
      </SharedTooltipTrigger>
      {typing.length > 0 ? (
        <span aria-hidden className="max-w-48 truncate max-sm:hidden">
          {presenceSummary(typing, m)}
        </span>
      ) : null}
    </div>
  );
}
