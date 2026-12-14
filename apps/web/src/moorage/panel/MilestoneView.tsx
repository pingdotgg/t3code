/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ChevronRightIcon, MessageSquareIcon, PlayIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { StartDialog } from "../pages/StartDialog";
import type { ProjectEntry } from "../products/data";
import { workOf, type WorkRowView } from "../products/model";
import { WorkItemRow } from "../shared/WorkItemRow";
import {
  buildingSentence,
  buildOf,
  MILESTONE_GROUPS,
  milestoneRows,
  milestoneWork,
  waitingSentence,
  type MilestoneWork,
} from "./milestone";
import { openWorkItemBeside } from "./MoorageSurfaceContent";
import { pretend } from "./pretend";
import { itemKey, itemName } from "./workItem";

export { milestoneRows };

const openThread = (row: WorkRowView) => pretend(`The thread of ${itemName(row)}`);

function Progress({ work: { done, merged, total } }: { readonly work: MilestoneWork }) {
  if (total === 0) return null;
  const share = (count: number) => ({ width: `${(count / total) * 100}%` });
  return (
    <div className="mt-4">
      <div aria-hidden className="flex h-1.5 overflow-hidden rounded-full bg-foreground/10">
        <span className="bg-success" style={share(done)} />
        <span className="bg-muted-foreground/40" style={share(merged)} />
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
        <span className="font-medium text-foreground">
          {done} of {total} done
        </span>
        {merged > 0 ? `, ${merged} merged and waiting for a release` : ""}
      </p>
    </div>
  );
}

/** What is being built and what waits for the person, with the one button that moves it on. */
function NowStrip({
  work,
  onRun,
  onOpen,
}: {
  readonly work: MilestoneWork;
  readonly onRun: () => void;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  const { needsYou, building, toAccept, toStart } = work;
  const waiting = waitingSentence(work);
  const asks = needsYou.length > 0;
  const variant = asks ? "default" : "outline";
  const first = needsYou[0];
  const running = building.find((row) => buildOf(row)?.thread);
  return (
    <section
      aria-label="What happens now"
      className={cn(
        "mt-4 flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-lg border px-3 py-2.5",
        asks ? "border-transparent bg-decision/8 dark:bg-decision/16" : "bg-muted/40",
      )}
    >
      <div className="min-w-48 flex-1">
        <p className="text-sm font-medium">{buildingSentence(work)}</p>
        {waiting ? (
          <p
            className={cn(
              "mt-0.5 text-xs",
              asks ? "text-decision-foreground" : "text-muted-foreground",
            )}
          >
            {waiting}
          </p>
        ) : null}
      </div>
      {toAccept.length + toStart.length > 0 ? (
        <Button size="xs" variant={variant} onClick={onRun}>
          <PlayIcon />
          Run
        </Button>
      ) : first ? (
        <Button size="xs" variant={variant} onClick={() => onOpen(first)}>
          Open {itemName(first)}
        </Button>
      ) : running ? (
        <Button size="xs" variant={variant} onClick={() => openThread(running)}>
          <MessageSquareIcon />
          Open thread
        </Button>
      ) : null}
    </section>
  );
}

function Rows({
  rows,
  selected,
  onOpen,
}: {
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly selected: string | null;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  return rows.map((row) => {
    const build = row.state === "in_progress" ? buildOf(row) : undefined;
    return (
      <div key={itemKey(row)} className={cn("flex items-center gap-1", build?.thread && "pr-1.5")}>
        <div className="min-w-0 flex-1">
          <WorkItemRow
            row={row}
            selected={selected === itemKey(row)}
            aside={build?.by}
            onOpen={onOpen}
          />
        </div>
        {build?.thread ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Open the thread “${build.thread}”`}
                onClick={() => openThread(row)}
              />
            }
            label={`Open the thread “${build.thread}”`}
          >
            <MessageSquareIcon />
          </SharedTooltipTrigger>
        ) : null}
      </div>
    );
  });
}

export function MilestoneView({
  project,
  milestoneKey,
  threadRef,
  selected = null,
  onRun,
}: {
  readonly project: ProjectEntry;
  readonly milestoneKey: string;
  readonly threadRef: ScopedThreadRef;
  /** Not used any more: the boxes that chose one state are gone. The panel still passes both. */
  readonly group?: string | null;
  readonly onGroup?: (group: string | null) => void;
  /** The open item beside it, as `project:number`. */
  readonly selected?: string | null;
  /** Given where the Milestone is the page itself, which asks the question and has no tab to close. */
  readonly onRun?: () => void;
}) {
  const [asking, setAsking] = useState(false);
  /** Each fold the person opened or closed, and which item was open then. */
  const [folds, setFolds] = useState<
    Readonly<Record<string, { readonly open: boolean; readonly at: string | null }>>
  >({});
  const { milestones } = workOf([project]);
  const milestone = milestones.find((entry) => entry.key === milestoneKey);
  if (!milestone)
    return <p className="p-4 text-sm text-muted-foreground">This Milestone is gone.</p>;

  const work = milestoneWork(milestone);
  const open = (row: WorkRowView) => openWorkItemBeside(threadRef, row);
  const close = () =>
    useRightPanelStore
      .getState()
      .closeSurface(threadRef, `moorage:milestone:${project.slug}:${milestoneKey}`);

  return (
    <article
      aria-label={milestone.title}
      className="h-full min-h-0 overflow-y-auto scrollbar-gutter-both bg-background"
    >
      <div className="mx-auto max-w-3xl pb-6">
        <div className="flex min-h-10 items-center gap-3 pt-1 pr-2 pl-4 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{project.name} / Milestone</span>
          {onRun ? null : (
            <Button size="icon-xs" variant="ghost" aria-label="Close Milestone" onClick={close}>
              <XIcon />
            </Button>
          )}
        </div>
        <header className="px-4 pt-1 pb-3">
          <h2 className="text-base leading-snug font-semibold [overflow-wrap:anywhere]">
            {milestone.title}
          </h2>
          {milestone.outcome ? (
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
              {milestone.outcome}
            </p>
          ) : null}
          <Progress work={work} />
          <NowStrip work={work} onRun={onRun ?? (() => setAsking(true))} onOpen={open} />
        </header>
        {MILESTONE_GROUPS.map(({ key, label, folded }) => {
          const rows = milestoneRows(work.rows, milestone, key);
          if (rows.length === 0) return null;
          const list = <Rows rows={rows} selected={selected} onOpen={open} />;
          const heading = `${label} · ${rows.length}`;
          if (!folded)
            return (
              <section key={key} aria-label={label} className="px-1 pt-3">
                <h3 className="px-3 pb-1 text-xs font-medium text-muted-foreground">{heading}</h3>
                {list}
              </section>
            );
          // The arrows of an open item walk into a fold too, which then opens to show its row.
          const entered =
            folds[key]?.at !== selected && rows.some((row) => itemKey(row) === selected);
          const shown = entered || folds[key]?.open === true;
          return (
            <div key={key} className="px-1 pt-3">
              <Collapsible
                open={shown}
                onOpenChange={(next) =>
                  setFolds((before) => ({ ...before, [key]: { open: next, at: selected } }))
                }
              >
                <h3>
                  <CollapsibleTrigger className="flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
                    {heading}
                    <ChevronRightIcon
                      aria-hidden
                      className={cn("size-3.5 transition-transform", shown && "rotate-90")}
                    />
                  </CollapsibleTrigger>
                </h3>
                <CollapsiblePanel>{list}</CollapsiblePanel>
              </Collapsible>
            </div>
          );
        })}
      </div>
      {onRun ? null : (
        <StartDialog
          pending={asking ? { kind: "milestone", milestone } : null}
          onClose={() => setAsking(false)}
        />
      )}
    </article>
  );
}
