/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { WorkEvent } from "@t3tools/client-runtime/moorage-sample-work";
import {
  CheckIcon,
  CircleCheckIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  RocketIcon,
  ServerIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { PullRequestMetaLine } from "~/components/pullRequest/pullRequestPresentation";
import type { WorkRowView } from "../products/model";
import { timeAgo } from "./workItem";

const EVENTS: Record<WorkEvent["kind"], { icon: LucideIcon; title: (event: WorkEvent) => string }> =
  {
    filed: { icon: PlusIcon, title: () => "Filed" },
    accepted: { icon: CheckIcon, title: () => "Accepted" },
    started: { icon: PlayIcon, title: () => "Started" },
    "pull-request": {
      icon: PullRequestGlyph.pullRequest,
      title: (event) => `Opened pull request ${event.pullRequest}`,
    },
    note: { icon: MessageSquareIcon, title: () => "Note" },
    merged: {
      icon: PullRequestGlyph.merged,
      title: (event) => `Merged pull request ${event.pullRequest}`,
    },
    "on-dev": { icon: ServerIcon, title: () => "Put on dev" },
    released: { icon: RocketIcon, title: () => "Released" },
    done: { icon: CircleCheckIcon, title: () => "Confirmed and marked Done" },
    rejected: { icon: XIcon, title: () => "Rejected" },
  };

/** A decision keeps the words it was made with. */
const QUOTED: ReadonlySet<WorkEvent["kind"]> = new Set(["accepted", "rejected", "done"]);

/** Everything that happened to an item, newest first. */
export function WorkItemActivity({ row }: { readonly row: WorkRowView }) {
  const events = (row.record.events ?? []).toSorted(
    (left, right) => left.hoursAgo - right.hoursAgo,
  );
  if (events.length === 0)
    return <p className="px-4 py-3 text-sm text-muted-foreground">Nothing has happened yet.</p>;
  return (
    <ol className="px-4 pt-4 pb-6">
      {events.map((event) => {
        const { icon: Icon, title } = EVENTS[event.kind];
        return (
          <li
            key={`${event.kind}:${event.hoursAgo}`}
            className="relative pb-5 pl-10 before:absolute before:top-7 before:bottom-0 before:left-3.5 before:w-px before:bg-border/60 last:pb-0 last:before:hidden"
          >
            <span className="absolute top-0 left-0 grid size-7 place-items-center rounded-full bg-muted text-muted-foreground">
              <Icon aria-hidden className="size-3.5" />
            </span>
            <p className="pt-1 text-sm font-medium">{title(event)}</p>
            <PullRequestMetaLine className="flex-wrap text-xs text-muted-foreground">
              <span>{event.by}</span>
              <span>{timeAgo(event.hoursAgo)}</span>
              {event.thread ? (
                <span>
                  {event.kind === "started" ? "in" : "from"} “{event.thread}”
                </span>
              ) : null}
            </PullRequestMetaLine>
            {event.words ? (
              <p className="mt-1.5 text-sm leading-relaxed">
                {QUOTED.has(event.kind) ? `“${event.words}”` : event.words}
              </p>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
