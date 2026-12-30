/**
 * The live feed of one to-do's box: what the working agent said, thought, sent to the person and
 * heard back, newest last. Each line carries a compact relative time so a glance separates fresh
 * activity from stale lines.
 */

import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import type { FeedEntry } from "@t3tools/society/protocol";
import { T, useGT, useMessages } from "gt-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { cn, Spinner } from "./ui";

const KIND_CLASS: Record<FeedEntry["kind"], string> = {
  said: "text-foreground",
  thought: "italic text-muted-foreground",
  to_you: "text-foreground",
  you: "text-secondary-label",
  error: "text-destructive",
};

/** The newest complete feed line, for a caption's second line. Streaming text never reaches it. */
export function latestFeedLine(entries: readonly FeedEntry[] | undefined): string | null {
  const newest = entries?.at(-1);
  return newest ? newest.text : null;
}

function FeedTime({ ts }: { readonly ts: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  const label = formatCompactRelativeTime(ts, m, Date.parse(`${nowMinute}:00.000Z`));
  if (label.length === 0) return null;
  return <span className="shrink-0 text-3xs tabular-nums text-muted-foreground">{label}</span>;
}

function FeedLine({ entry }: { readonly entry: FeedEntry }) {
  return (
    <li className="flex items-start gap-1.5 leading-4">
      <span className={cn("min-w-0 flex-1 break-words text-3xs", KIND_CLASS[entry.kind])}>
        {entry.kind === "you" ? (
          <>
            <span className="me-1 font-semibold text-foreground">
              <T>You</T>
            </span>
            {entry.text}
          </>
        ) : entry.kind === "to_you" ? (
          <>
            <span className="me-1 font-semibold text-foreground">
              <T>To you</T>
            </span>
            {entry.text}
          </>
        ) : (
          entry.text
        )}
        {entry.kind === "you" && entry.state ? (
          <span className="ms-1 text-muted-foreground">
            {entry.state === "queued" ? <T>queued</T> : <T>not delivered</T>}
          </span>
        ) : null}
      </span>
      <FeedTime ts={entry.ts} />
    </li>
  );
}

export interface TodoFeedProps {
  readonly entries: readonly FeedEntry[] | undefined;
  readonly loading?: boolean | undefined;
  readonly className?: string | undefined;
}

export function TodoFeed({ entries, loading = false, className }: TodoFeedProps) {
  const gt = useGT();
  const list = entries ?? [];
  return (
    <div
      data-todo-feed=""
      className={cn(
        "flex h-full min-h-0 flex-col overflow-y-auto overscroll-contain pe-0.5",
        className,
      )}
    >
      {list.length === 0 ? (
        loading ? (
          <span className="flex items-center gap-1.5 text-3xs text-muted-foreground">
            <Spinner size="xs" tone="muted" />
          </span>
        ) : (
          <span className="text-3xs text-muted-foreground">
            <T>No updates yet</T>
          </span>
        )
      ) : (
        <ol className="flex flex-col gap-1" aria-label={gt`Live activity`}>
          {list.map((entry) => (
            <FeedLine key={entry.id} entry={entry} />
          ))}
        </ol>
      )}
    </div>
  );
}
