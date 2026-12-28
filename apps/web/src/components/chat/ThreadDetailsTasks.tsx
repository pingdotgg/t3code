import {
  taskProgressLabels,
  taskTitle,
  type TaskProgress,
} from "@t3tools/client-runtime/task-progress";
import { useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, ListChecksIcon, PercentIcon } from "lucide-react";
import { useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { TaskSteps } from "./TaskSteps";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

function TaskChecklist({
  progress,
  surface,
}: {
  progress: TaskProgress;
  surface: "composer" | "compact" | "full";
}) {
  const [open, setOpen] = useState<boolean>();
  const expanded = open ?? surface === "full";
  const showPercent = useClientSettings((settings) => settings.showTaskPercentage);
  const labels = taskProgressLabels(progress, expanded, showPercent, useMessages());
  const composer = surface === "composer";
  const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon;

  return (
    <div className="min-w-0 text-xs text-foreground">
      <div className="flex items-center gap-1 pe-1.5">
        <button
          type="button"
          aria-label={labels.expand}
          aria-description={labels.summary}
          aria-expanded={expanded}
          onClick={() => setOpen(!expanded)}
          className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5 text-start hover:bg-foreground/5"
        >
          <ListChecksIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium">{labels.title}</span>
          <span dir="auto" className="min-w-0 flex-1 truncate text-muted-foreground">
            {!expanded && labels.summary}
          </span>
          <span
            className={cn("shrink-0 font-medium tabular-nums", !progress.current && "text-success")}
          >
            {labels.count}
          </span>
          <Chevron className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
        <Button
          variant={showPercent ? "secondary" : "ghost-muted"}
          size="xs"
          aria-label={labels.toggle}
          title={labels.toggle}
          onClick={() => void updateClientSettings({ showTaskPercentage: !showPercent })}
        >
          {showPercent ? (
            <span className="tabular-nums">{labels.percentage}</span>
          ) : (
            <PercentIcon />
          )}
        </Button>
      </div>
      {composer && (
        <div
          role="progressbar"
          aria-label={labels.title}
          aria-valuenow={progress.percent}
          className="h-0.5 bg-foreground/10"
        >
          <div className="h-full bg-foreground/70" style={{ width: labels.percentage }} />
        </div>
      )}
      {expanded && (
        <div
          data-thread-details-task-list={composer ? undefined : ""}
          className={cn(
            "overflow-y-auto overscroll-contain px-3 py-2",
            composer ? "max-h-[30dvh]" : "max-h-48",
          )}
        >
          <TaskSteps steps={progress.steps} />
        </div>
      )}
    </div>
  );
}

export function ThreadTaskStrip({ progress }: { progress: TaskProgress }) {
  return (
    <div className="mb-2 overflow-hidden rounded-xl bg-card ring-1 ring-border/70 ring-inset">
      <TaskChecklist progress={progress} surface="composer" />
    </div>
  );
}

export function ThreadDetailsTasks({
  progress,
  compact,
}: {
  progress: TaskProgress;
  compact: boolean;
}) {
  const m = useMessages();
  return (
    <ThreadDetailsSection
      headingId="thread-details-tasks-heading"
      title={m(taskTitle)}
      showHeading={false}
      data-thread-details-compact-rows={compact || undefined}
    >
      <TaskChecklist progress={progress} surface={compact ? "compact" : "full"} />
    </ThreadDetailsSection>
  );
}
