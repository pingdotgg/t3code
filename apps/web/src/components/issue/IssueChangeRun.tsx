import type { ReactNode } from "react";

import { Badge } from "../ui/badge";

import { IssueChangeRow } from "./IssueChangeRow";
import { issueChangeLines } from "./issueChangeLines.logic";
import type { IssueTimelineItem } from "./issueActivity.logic";

type Sentence = Parameters<typeof IssueChangeRow>[0]["sentence"];

/** A person's run of changes: one line when it is a single change, else a card with a row each. */
export function IssueChangeRun({
  item,
  actor,
  time,
  sentence,
  sprint,
  dates,
}: {
  item: Extract<IssueTimelineItem, { kind: "events" }>;
  actor: ReactNode;
  time: ReactNode;
  sentence: Sentence;
  /** The sprint this run happened in, where the history says. */
  sprint: string | null;
  /** When that sprint ran, where a team schedule names it. */
  dates: string | null;
}) {
  const lines = issueChangeLines(item.events);
  const chip =
    sprint === null ? null : (
      <Badge size="sm" variant="outline" className="shrink-0">
        {sprint}
        {dates === null ? null : <span className="font-normal opacity-70"> · {dates}</span>}
      </Badge>
    );
  const [only] = lines;
  if (lines.length === 1 && only !== undefined) {
    return (
      <div className="flex items-baseline gap-2 px-1 text-xs">
        <span className="flex max-w-[45%] shrink-0 text-muted-foreground">{actor}</span>
        <IssueChangeRow line={only} sentence={sentence} className="min-w-0 flex-1" />
        {chip}
        <span className="shrink-0 text-muted-foreground">{time}</span>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border/50 px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-3 text-muted-foreground">
        {actor}
        <span className="flex shrink-0 items-center gap-2">
          {chip}
          {time}
        </span>
      </div>
      <div className="ml-[7.5px] flex flex-col gap-1 border-l border-border/60 pl-[13px]">
        {lines.map((line, index) => (
          <IssueChangeRow key={index} line={line} sentence={sentence} />
        ))}
      </div>
    </div>
  );
}
