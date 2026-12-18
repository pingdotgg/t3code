import { spokenOutcomeLabel } from "@t3tools/client-runtime/voice-updates";
import type { SpokenOutcome } from "@t3tools/shared/toolOutput";
import { useMessages } from "gt-react";
import { Volume2Icon, VolumeXIcon } from "lucide-react";

import { cn } from "~/lib/utils";

/** A line an agent said with `speak_to_user`, and what became of the audio. */
export function SpokenMessageRow(props: {
  readonly id: string;
  readonly text: string;
  readonly spoken: SpokenOutcome;
}) {
  const m = useMessages();
  const outcome = spokenOutcomeLabel(props.spoken, m);
  const Icon = props.spoken.state === "not_spoken" ? VolumeXIcon : Volume2Icon;
  return (
    <div
      data-spoken-message={props.spoken.state}
      className="flex min-w-0 items-start gap-2 px-1 py-0.5"
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-icon-muted" />
      <div className="flex min-w-0 flex-col">
        <p className="min-w-0 text-sm text-foreground wrap-anywhere">{props.text}</p>
        {outcome === null ? null : (
          <p
            className={cn(
              "min-w-0 text-xs wrap-anywhere",
              props.spoken.state === "not_spoken"
                ? "text-warning-foreground"
                : "text-muted-foreground",
            )}
          >
            {outcome}
          </p>
        )}
      </div>
    </div>
  );
}
