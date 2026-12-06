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
}

/** Matches ThreadStatusLine, so every line at the end of the timeline reads as one family. */
const lineClassName = cn(
  "mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
  // Inline actions keep their text size but get a finger-sized hit area on touch.
  "pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5",
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none",
);

/** One line of thread state at the end of the timeline: icon, title, detail, then actions. */
function ThreadNowLine({
  item,
  announce = false,
}: {
  readonly item: ThreadNowItem;
  /** Announces the line when it appears; only for something that needs the user. */
  readonly announce?: boolean;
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
      role={announce ? "alert" : undefined}
      className={cn(lineClassName, "items-baseline")}
      data-thread-now-line="true"
    >
      <span aria-hidden className="flex size-3.5 shrink-0 self-center items-center justify-center">
        {item.icon}
      </span>
      <span ref={textRef} className="min-w-0 truncate">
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
        <span className="ms-1.5 flex shrink-0 items-baseline gap-2.5">{item.actions}</span>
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
 * then the goal and the agent's brief.
 */
export function ThreadNow({
  attention,
  work,
  goal,
  brief = null,
}: {
  /** Something that needs you elsewhere, such as a subagent's question. */
  readonly attention: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  readonly goal: ThreadNowItem | null;
  /** The goal and next step the agent keeps; its popover holds T3's whole status. */
  readonly brief?: ThreadNowItem | null;
}): ReactNode {
  return (
    <>
      {attention ? <ThreadNowLine item={attention} announce /> : null}
      {work ? <ThreadNowLine item={work} /> : null}
      {goal ? <ThreadNowLine item={goal} /> : null}
      {brief ? <ThreadNowLine item={brief} /> : null}
    </>
  );
}
