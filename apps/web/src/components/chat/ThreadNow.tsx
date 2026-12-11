import { CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";

import { observeResize } from "~/lib/observeResize";
import { threadSyncLabel, type ThreadSyncPhase } from "../../threadSync";
import { cn } from "~/lib/utils";
import { useMessages } from "gt-react";

/** A line of thread state for the end of the timeline. */
export interface ThreadNowItem {
  readonly id: string;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  /** The line needs the person, so a screen reader announces it as an alert. */
  readonly needsPerson?: boolean;
}

/** Matches ThreadStatusLine, so every line at the end of the timeline reads as one family. */
const lineClassName = cn(
  "mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
  // Inline actions keep their text size but get a finger-sized hit area on touch.
  "pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5",
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none",
);

/**
 * One line of thread state at the end of the timeline: icon, title, detail, then actions. A
 * wrapping line lets a long title or detail run over several lines and moves its actions below
 * when they do not fit, so a question is never cut off.
 */
function ThreadNowLine({
  item,
  role,
  wrap = false,
}: {
  readonly item: ThreadNowItem;
  /** `alert` announces the line when it appears, for something that needs the user. */
  readonly role?: "alert" | "status";
  readonly wrap?: boolean;
}) {
  const textRef = useRef<HTMLSpanElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only layout knows whether the text fits, and new text can overflow without a resize; actions that only repeat the text show when it does not fit
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const measure = () =>
      text.parentElement?.toggleAttribute("data-text-cut-off", text.scrollWidth > text.clientWidth);
    measure();
    return observeResize(text, measure);
  });
  return (
    <div
      role={role}
      className={cn(lineClassName, wrap ? "flex-wrap items-baseline" : "items-baseline")}
      data-thread-now-line="true"
    >
      <span
        aria-hidden
        className={cn(
          "flex size-3.5 shrink-0 items-center justify-center",
          wrap ? "self-start mt-px" : "self-center",
        )}
      >
        {item.icon}
      </span>
      <span
        ref={textRef}
        className={cn("min-w-0", wrap ? "flex-1 basis-40 wrap-anywhere" : "truncate")}
      >
        {item.title}
        {item.description ? (
          <>
            {" "}
            <span className="ms-0.5 text-muted-foreground/60 light:text-muted-foreground/80">
              {item.description}
            </span>
          </>
        ) : null}
      </span>
      {item.actions ? (
        <span className={cn("ms-1.5 flex items-baseline gap-2.5", wrap ? "flex-wrap" : "shrink-0")}>
          {item.actions}
        </span>
      ) : null}
    </div>
  );
}

export function ThreadSyncStatus({ phase }: { readonly phase: ThreadSyncPhase }) {
  const m = useMessages();
  return (
    <div
      className={cn(lineClassName, "pb-0")}
      role={phase === "failed" ? "alert" : "status"}
      data-composer-sync-status={phase}
    >
      {phase === "failed" ? <CircleAlertIcon aria-hidden /> : <RefreshCwIcon aria-hidden />}
      <span className="truncate">{threadSyncLabel(phase, m)}</span>
    </div>
  );
}

/**
 * What the thread is doing now, at the end of the timeline: what needs you, background work,
 * then the goal.
 */
export function ThreadNow({
  attention,
  pair = null,
  work,
  syncPhase = null,
  goal,
}: {
  /** Something that needs you elsewhere, such as a subagent's question. */
  readonly attention: ThreadNowItem | null;
  /** The line a dispatch pair started from this chat puts here. */
  readonly pair?: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  readonly syncPhase?: ThreadSyncPhase | null;
  readonly goal: ThreadNowItem | null;
}): ReactNode {
  return (
    <>
      {attention ? <ThreadNowLine item={attention} role="alert" /> : null}
      {pair ? (
        <ThreadNowLine item={pair} role={pair.needsPerson ? "alert" : "status"} wrap />
      ) : null}
      {work ? <ThreadNowLine item={work} /> : null}
      {syncPhase ? <ThreadSyncStatus phase={syncPhase} /> : null}
      {goal ? <ThreadNowLine item={goal} /> : null}
    </>
  );
}
