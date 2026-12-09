import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import type { DailySummary, StandupGroups } from "./dailySummary.logic";
import { DailyLine } from "./DailyLine";

const BUCKETS = ["done", "inProgress", "new", "blocked"] as const;

export function useBucketHeadings(): Record<keyof StandupGroups, string> {
  const gt = useGT();
  return { done: gt`Done`, inProgress: gt`In progress`, new: gt`New`, blocked: gt`Blocked` };
}

/** What the daily-update skill still needs before there is anything to show. */
export function DailySetupNote({
  setup,
}: {
  setup: "skill-missing" | "config-missing" | "no-directory";
}) {
  const gt = useGT();
  return setup === "skill-missing"
    ? gt`Install the daily-update skill in ~/.agents/skills/daily-update to see your daily summary here.`
    : setup === "config-missing"
      ? gt`Copy the daily-update skill's config.example.json to config.json and fill it in to see your daily summary here.`
      : gt`Set output.directory in the daily-update skill's config.json to see your daily summary here.`;
}

/**
 * A saved update as a document: Done, In progress, New and Blocked, each with its count, and
 * the 30-second update itself when the file has no buckets. "standup" sets it large, to read
 * aloud. Each `#1234` opens its item.
 */
export function DailyDocument({
  summary,
  size,
  onOpenItem,
}: {
  summary: DailySummary;
  size: "page" | "standup";
  onOpenItem: (id: string) => void;
}) {
  const gt = useGT();
  const headings = useBucketHeadings();
  const text = size === "standup" ? "text-lg leading-relaxed" : "text-sm leading-relaxed";
  const empty = BUCKETS.every((key) => summary.groups[key].length === 0);
  if (empty) {
    return (
      <ul className={cn("flex flex-col gap-2", text)}>
        {summary.lines.map((line, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- lines of one saved file
          <li key={index}>
            <DailyLine line={line} onOpenItem={onOpenItem} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className={cn("flex flex-col", size === "standup" ? "gap-8" : "gap-6")}>
      {/* Standup reads out only what there is; the page keeps every heading in place. */}
      {BUCKETS.filter((key) => size === "page" || summary.groups[key].length > 0).map((key) => (
        <section key={key} className="flex flex-col gap-2">
          <h2 className="m-0 flex items-baseline gap-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
            {headings[key]}
            <span className="tabular-nums text-foreground">{summary.groups[key].length}</span>
          </h2>
          {summary.groups[key].length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">{gt`Nothing here.`}</p>
          ) : (
            <ul className={cn("flex list-disc flex-col gap-2 pl-6", text)}>
              {summary.groups[key].map((entry, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- entries of one saved file
                <li key={index}>
                  <DailyLine line={entry} onOpenItem={onOpenItem} />
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

export const readableTime = (iso: string) =>
  Number.isNaN(Date.parse(iso)) ? iso : new Date(iso).toLocaleString();
