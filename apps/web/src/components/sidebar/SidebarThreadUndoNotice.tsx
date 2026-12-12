import { useAtomValue } from "@effect/atom-react";
import { msg, useMessages, plural, part } from "gt-react";
import { Undo2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  threadUndoLabel,
  undoLatestThreadAction,
  useThreadUndoNotice,
} from "../../hooks/showThreadUndoNotice";
import { cn } from "../../lib/utils";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { InlineButton } from "../ui/button";
import { SidebarMenuItem } from "../ui/sidebar";

const SHORT_SUMMARY = {
  Settled: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Settled,",
        other: part`Settled ${{ count }},`,
      },
    )}`,
  Snoozed: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Snoozed,",
        other: part`Snoozed ${{ count }},`,
      },
    )}`,
  Unpinned: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Unpinned,",
        other: part`Unpinned ${{ count }},`,
      },
    )}`,
  Archived: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Archived,",
        other: part`Archived ${{ count }},`,
      },
    )}`,
  Discarded: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Discarded,",
        other: part`Discarded ${{ count }},`,
      },
    )}`,
};

const UNDO_NOTICE_EXIT_MS = 250;

/** Fills the free space in the sidebar footer's utility row, so it never moves or covers the list. */
export function SidebarThreadUndoNotice() {
  const notice = useThreadUndoNotice((state) => state.notice);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const m = useMessages();
  // Short enough to fit beside the utility icons; screen readers hear the full summary.
  const summary = notice ? m(SHORT_SUMMARY[notice.action]({ count: notice.count })) : null;

  // Keeps the last text on screen while it fades out, then unmounts on transitionend.
  const [shownSummary, setShownSummary] = useState(summary);
  if (summary && summary !== shownSummary) setShownSummary(summary);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fallback timer that unmounts the notice if CSS transitions are suppressed and transitionend never fires
  useEffect(() => {
    if (summary !== null || shownSummary === null) return;
    const timeoutId = window.setTimeout(() => setShownSummary(null), UNDO_NOTICE_EXIT_MS);
    return () => window.clearTimeout(timeoutId);
  }, [shownSummary, summary]);
  const text = summary ?? shownSummary;
  if (!text) return null;

  return (
    <SidebarMenuItem
      className="@container flex min-w-4 flex-1"
      aria-hidden={!summary}
      inert={!summary}
    >
      <div
        onTransitionEnd={(event) => {
          if (!summary && event.target === event.currentTarget) setShownSummary(null);
        }}
        // Reversed wrap: a summary that does not fit beside the undo button drops to a
        // second line that overflow hides, instead of truncating mid-word. Browse mode
        // reads the button first; the live announcement carries the full sentence.
        className={cn(
          "flex h-6 min-w-0 flex-1 flex-row-reverse flex-wrap gap-x-1 overflow-hidden text-2xs leading-6 whitespace-nowrap text-sidebar-muted-foreground transition-opacity duration-200 ease-out starting:opacity-0",
          !summary && "opacity-0",
        )}
      >
        <InlineButton className="min-w-0 shrink" onClick={undoLatestThreadAction}>
          {/* The icon's negative margin cancels its width, so beside the label it sits in
              clipped space; once the label is too wide it wraps away and the icon shows. */}
          <span className="flex h-6 min-w-0 flex-wrap justify-end overflow-hidden">
            <Undo2Icon className="-ml-4 h-6 w-4" />
            <span>{threadUndoLabel(keybindings, m)}</span>
          </span>
        </InlineButton>
        <span>{text}</span>
      </div>
    </SidebarMenuItem>
  );
}
