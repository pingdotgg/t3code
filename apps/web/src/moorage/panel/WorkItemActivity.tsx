/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { WorkEvent } from "@t3tools/client-runtime/moorage-sample-work";
import {
  CheckIcon,
  CircleCheckIcon,
  ListChecksIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  RocketIcon,
  ServerIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import type { WorkRowView } from "../products/model";
import { Happening, Timeline } from "./Timeline";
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
    spec: { icon: ListChecksIcon, title: (event) => `Changed spec line ${event.specLine?.number}` },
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
    <div className="px-4 pt-4 pb-6">
      <Timeline>
        {events.map((event) => (
          <Happening
            key={`${event.kind}:${event.hoursAgo}`}
            icon={EVENTS[event.kind].icon}
            title={EVENTS[event.kind].title(event)}
            facts={[
              event.by,
              timeAgo(event.hoursAgo),
              ...(event.thread
                ? [`${event.kind === "started" ? "in" : "from"} “${event.thread}”`]
                : []),
            ]}
            change={event.specLine && { ...event.specLine, why: event.words }}
            words={event.words && QUOTED.has(event.kind) ? `“${event.words}”` : event.words}
          />
        ))}
      </Timeline>
    </div>
  );
}
