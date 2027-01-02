import { captainStatusText, type CaptainStatus } from "@t3tools/client-runtime/state/captain";
import { T, useMessages } from "gt-react";
import { CircleDashedIcon, CircleHelpIcon } from "lucide-react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { InlineButton } from "../ui/button";

/** The last line of a captain's chat while anything is still going on, or went wrong. */
export function CaptainStatusLine(props: {
  readonly status: CaptainStatus;
  readonly onShowActivity: () => void;
  readonly onShowThreads: (() => void) | undefined;
}) {
  const m = useMessages();
  const { status } = props;
  return (
    <div
      data-captain-status={status.kind}
      className="mx-auto flex h-10 w-full max-w-(--chat-content-max-width) items-start px-1 pt-1 text-xs text-muted-foreground"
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
        <span className="flex items-center gap-1.5">
          {captainStatusText(status, m)}
          <InlineButton onClick={props.onShowActivity}>
            <T>Show its activity</T>
          </InlineButton>
        </span>
      ) : null}
      {/* ThreadActivityAnnouncer speaks the turn. This region stays mounted so that its text is a
          change to it, which screen readers announce more reliably than a new region. */}
      <span role="status">
        {status.kind !== "threads" ? null : props.onShowThreads ? (
          <button
            type="button"
            onClick={props.onShowThreads}
            className="flex h-4 cursor-pointer items-center gap-1.5 rounded-sm tabular-nums outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <ThreadsStatus status={status} />
          </button>
        ) : (
          <span className="flex h-4 items-center gap-1.5 tabular-nums">
            <ThreadsStatus status={status} />
          </span>
        )}
      </span>
    </div>
  );
}

function ThreadsStatus({ status }: { readonly status: CaptainStatus & { kind: "threads" } }) {
  return (
    <>
      {status.needsYou ? (
        <CircleHelpIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
      ) : (
        <CircleDashedIcon aria-hidden className="size-3.5 shrink-0 text-info-foreground" />
      )}
      {status.label}
    </>
  );
}
