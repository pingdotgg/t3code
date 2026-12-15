import { T } from "gt-react";
import { TimerIcon } from "lucide-react";

import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useMinutesLeft, useWriteWindowLabels } from "../bots/writeWindowLabels";
import { Button } from "../ui/button";

/**
 * Above the composer while this person's write window on a bot is open: their writes there run
 * without asking until it ends, and End now brings asking back at once.
 */
export function TeamRelayWriteWindowBar({
  expiresAt,
  busy,
  onEnd,
}: {
  /** Seconds since the epoch. */
  readonly expiresAt: number;
  readonly busy: boolean;
  readonly onEnd: () => void;
}) {
  const labels = useWriteWindowLabels();
  const expiresAtMs = expiresAt * 1000;
  const minutes = useMinutesLeft(expiresAtMs);
  if (useDeadlinePassed(expiresAtMs)) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 border-t px-3 py-2 text-sm @md/pane:px-5"
    >
      <TimerIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
      <span className="flex-1">
        <T>The bot makes your writes here without asking until this window ends.</T>{" "}
        <span className="text-messaging-muted">{labels.timeLeft(minutes)}</span>
      </span>
      <Button size="xs" variant="outline" disabled={busy} onClick={onEnd}>
        <T>End now</T>
      </Button>
    </div>
  );
}
