import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  taskProgressLabels,
  taskTitle,
  type TaskProgress,
  type TaskRow,
} from "@t3tools/client-runtime/task-progress";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ListChecksIcon,
} from "lucide-react";
import { useState } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { buildThreadRouteParams } from "../../threadRoutes";
import { InlineButton } from "../ui/button";
import { Trace } from "../ui/trace";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { usePanelPresence } from "../../panelAnimations";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ProgressRing } from "./ProgressRing";
import { TaskStep } from "./TaskSteps";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

function TaskAgent({
  environmentId,
  agent,
}: {
  environmentId: EnvironmentId;
  agent: NonNullable<TaskRow["agent"]>;
}) {
  const { source, title } = agent;
  const parent = scopeThreadRef(environmentId, source.threadId);
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const linked = useLinkedThreadOpener(parent, source.remoteChild, title);
  const childId = source.childThreadId;
  const props = childId
    ? trigger((intent) =>
        openSideThread({
          threadRef: scopeThreadRef(environmentId, childId),
          panelRef: parent,
          intent,
          navigate: (ref) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(ref),
            }),
        }),
      )
    : linked && trigger(linked.open, { panel: linked.mode === "linked" });
  return (
    <div className="ms-6 mt-0.5 flex min-w-0 text-xs text-muted-foreground">
      {props?.onClick ? (
        <InlineButton tone="muted" className="max-w-full" {...props}>
          <BotIcon className="size-3.5" />
          <span dir="auto" className="truncate">
            {title}
          </span>
          <ArrowUpRightIcon className="size-3" />
        </InlineButton>
      ) : (
        <span dir="auto" className="truncate">
          {title}
        </span>
      )}
    </div>
  );
}

function TaskChecklist({
  progress,
  environmentId,
  composer = false,
}: {
  progress: TaskProgress;
  environmentId: EnvironmentId;
  composer?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const labels = taskProgressLabels(progress, expanded, useMessages(), showCompleted);
  const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon;

  return (
    <div className="min-w-0 text-xs text-foreground">
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger
          type="button"
          aria-label={labels.expand}
          aria-description={composer ? labels.summary : labels.percentage}
          className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-start hover:bg-foreground/5"
        >
          {composer ? (
            <ListChecksIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <span
              role="progressbar"
              aria-label={labels.title}
              aria-valuenow={labels.percent}
              className={progress.current ? "text-info" : "text-success"}
            >
              <ProgressRing percent={labels.percent} />
            </span>
          )}
          <span className="shrink-0 font-medium">{labels.title}</span>
          <span dir="auto" className="min-w-0 flex-1 truncate text-muted-foreground">
            {composer && !expanded && labels.summary}
          </span>
          {composer && labels.currentPercent && (
            <span className="tabular-nums">{labels.currentPercent}</span>
          )}
          {composer && (
            <span
              className={cn(
                "shrink-0 font-medium tabular-nums",
                !progress.current && "text-success",
              )}
            >
              {labels.count}
            </span>
          )}
          <Chevron className="size-3.5 shrink-0 text-muted-foreground" />
        </CollapsibleTrigger>
        {composer && (
          <div
            role="progressbar"
            aria-label={labels.title}
            aria-valuenow={labels.percent}
            className="h-0.5 bg-foreground/10"
          >
            <div
              className="h-full bg-foreground/70 motion-safe:transition-[width] motion-safe:duration-150"
              style={{ width: labels.percentage }}
            />
          </div>
        )}
        <CollapsiblePanel>
          <div
            data-thread-details-task-list={composer ? undefined : ""}
            aria-keyshortcuts={composer ? undefined : "Space Shift+Space"}
            className={cn(
              "overflow-y-auto overscroll-contain px-3 py-2",
              composer ? "max-h-[30dvh]" : "max-h-48",
            )}
          >
            <Trace role="list" data-plan-steps="">
              {labels.visibleRows.map((row) => (
                <div
                  key={row.step.id}
                  role="listitem"
                  aria-current={row.step.status === "running" ? "step" : undefined}
                  className="flex items-start gap-2"
                >
                  <div className="min-w-0 flex-1">
                    <TaskStep step={row.step} />
                    {row.agent && <TaskAgent agent={row.agent} environmentId={environmentId} />}
                  </div>
                </div>
              ))}
            </Trace>
            {progress.done > 0 && (
              <div className="mt-1">
                <InlineButton
                  tone="muted"
                  aria-expanded={showCompleted}
                  onClick={() => setShowCompleted(!showCompleted)}
                >
                  {showCompleted ? (
                    <ChevronUpIcon className="size-3.5" />
                  ) : (
                    <ChevronDownIcon className="size-3.5" />
                  )}
                  {labels.completedLabel}
                </InlineButton>
              </div>
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

export function ThreadTaskStrip({
  progress,
  environmentId,
}: {
  progress: TaskProgress | null;
  environmentId: EnvironmentId;
}) {
  const visible = progress !== null;
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { value } = usePanelPresence(visible, progress, !reducedMotion, environmentId, 150);
  if (!value) return null;
  return (
    <div
      inert={!visible}
      className={cn(
        "grid motion-safe:transition-[grid-template-rows,opacity,translate] motion-safe:duration-150 motion-safe:ease-out",
        visible
          ? "grid-rows-[1fr] starting:grid-rows-[0fr] starting:translate-y-1 starting:opacity-0"
          : "translate-y-1 grid-rows-[0fr] opacity-0",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="mb-2 overflow-hidden rounded-xl bg-card ring-1 ring-border/70 ring-inset">
          <TaskChecklist progress={value} environmentId={environmentId} composer />
        </div>
      </div>
    </div>
  );
}

export function ThreadDetailsTasks({
  progress,
  environmentId,
  compact,
}: {
  progress: TaskProgress;
  environmentId: EnvironmentId;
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
      <TaskChecklist progress={progress} environmentId={environmentId} />
    </ThreadDetailsSection>
  );
}
