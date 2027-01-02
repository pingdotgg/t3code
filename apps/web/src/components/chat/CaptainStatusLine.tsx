import { captainStatusText, type CaptainStatus } from "@t3tools/client-runtime/state/captain";
import { T, useMessages } from "gt-react";
import { CircleAlertIcon, CircleDashedIcon, CircleHelpIcon } from "lucide-react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { InlineButton } from "../ui/button";

/** The last line of a captain's chat while anything is still going on, or went wrong. */
export function CaptainStatusLine(props: {
  readonly status: CaptainStatus;
  readonly onShowActivity: () => void;
}) {
  const m = useMessages();
  const { status } = props;
  return (
    <div
      data-captain-status={status.kind}
      className="mx-auto flex min-h-10 w-full max-w-(--chat-content-max-width) items-start px-1 pt-1 text-xs text-muted-foreground"
    >
      {status.kind === "working" ? (
        <span className="relative flex h-4 items-center gap-2">
          <span ref={observeVisibleAnimation} aria-hidden className="flex gap-1.5">
            {[0, 1, 2].map((dot) => (
              <span
                key={dot}
                // A captain can work for hours: few repaints, and none while nobody looks.
                className="size-1.5 rounded-full bg-muted-foreground/60 [animation-play-state:var(--visible-animation-state,paused)]! [animation-timing-function:steps(6)]! motion-safe:animate-pulse"
                style={{ animationDelay: `${dot * 160}ms` }}
              />
            ))}
          </span>
          {status.label ?? <span className="sr-only">{captainStatusText(status, m)}</span>}
        </span>
      ) : status.kind === "unanswered" ? (
        <span className="flex flex-wrap items-center gap-x-1.5">
          <span className="flex items-center gap-1.5">
            <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
            {captainStatusText(status, m)}
          </span>
          <InlineButton onClick={props.onShowActivity}>
            <T>Show its activity</T>
          </InlineButton>
        </span>
      ) : null}
      {/* ThreadActivityAnnouncer speaks the turn. This region stays mounted so that its text is a
          change to it, which screen readers announce more reliably than a new region. */}
      <span
        role="status"
        className={
          status.kind === "threads" ? "flex h-4 items-center gap-1.5 tabular-nums" : undefined
        }
      >
        {status.kind === "threads" ? (
          <>
            {status.needsYou ? (
              <CircleHelpIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
            ) : (
              <CircleDashedIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
            )}
            {status.label}
          </>
        ) : null}
      </span>
    </div>
  );
}
