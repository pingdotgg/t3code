import { useAtomValue } from "@effect/atom-react";
import { msg, useMessages, plural, part } from "gt-react";
import { Undo2Icon } from "lucide-react";
import { useState } from "react";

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

const SHORT_SETTLED_WITH_NOTES = msg(
  "{count, plural, =1 {Settled} other {Settled {count}}} · {notes, plural, one {{notes} note marked done} other {{notes} notes marked done}},",
);

/**
 * Takes its own row under the sidebar footer's utility icons for about 5 seconds, so it never
 * moves or covers the list. A row of its own keeps it readable however many utility items show.
 */
export function SidebarThreadUndoNotice() {
  const notice = useThreadUndoNotice((state) => state.notice);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const m = useMessages();
<<<<<<< HEAD
  // Short enough to sit on one footer row beside Undo; screen readers hear the full summary.
  const summary =
    notice &&
    (notice.action === "Settled" && notice.notesMarkedDone > 0
      ? {
          text: m(SHORT_SETTLED_WITH_NOTES, {
            count: notice.count,
            notes: notice.notesMarkedDone,
          }),
          withNotes: true,
        }
      : { text: m(SHORT_SUMMARY[notice.action], { count: notice.count }), withNotes: false });
||||||| 163c174803
  // Short enough to fit beside the utility icons; screen readers hear the full summary.
  const summary = notice ? m(SHORT_SUMMARY[notice.action], { count: notice.count }) : null;
=======
  // Short enough to fit beside the utility icons; screen readers hear the full summary.
  const summary = notice ? m(SHORT_SUMMARY[notice.action]({ count: notice.count })) : null;
>>>>>>> 48308f146c

  // Keeps the last text on screen while it fades out, then unmounts on transitionend.
  const [shownSummary, setShownSummary] = useState(summary);
  if (summary && summary.text !== shownSummary?.text) setShownSummary(summary);
  const shown = summary ?? shownSummary;
  if (!shown) return null;
  const { text, withNotes } = shown;

  return (
    <SidebarMenuItem
      className="@container order-last flex min-w-0 basis-full"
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
        // With notes the summary is too long to hide, so that line grows to fit it.
        className={cn(
          "flex h-6 min-w-0 flex-1 flex-row-reverse flex-wrap gap-x-1 overflow-hidden text-2xs leading-6 whitespace-nowrap text-sidebar-muted-foreground transition-opacity duration-200 ease-out starting:opacity-0",
          withNotes && "h-auto min-h-6 flex-wrap-reverse items-end leading-4 whitespace-normal",
          !summary && "opacity-0",
        )}
      >
        <InlineButton className="min-w-0 shrink" onClick={undoLatestThreadAction}>
          {/* The icon's negative margin cancels its width, so beside the label it sits in
              clipped space; once the label is too wide it wraps away and the icon shows. */}
          <span className="flex h-6 min-w-0 flex-wrap justify-end overflow-hidden">
            <Undo2Icon className="-ml-4 h-6 w-4 @max-[1rem]:invisible" />
            <span>{threadUndoLabel(keybindings, m)}</span>
          </span>
        </InlineButton>
        <span className={cn(withNotes && "max-w-full min-w-0 py-1")}>{text}</span>
      </div>
    </SidebarMenuItem>
  );
}
