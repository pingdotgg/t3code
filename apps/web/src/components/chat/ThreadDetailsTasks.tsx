import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  parseTaskPercentage,
  setTaskPercentage,
  taskPercentageHint,
  taskProgressLabels,
  taskTitle,
  type TaskProgress,
  type TaskRow,
} from "@t3tools/client-runtime/task-progress";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ListChecksIcon,
  PercentIcon,
} from "lucide-react";
import { useState } from "react";

import {
  persistClientSettingsUpdate,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Trace } from "../ui/trace";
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

function TaskPercentage({ row }: { row: TaskRow }) {
  const m = useMessages();
  if (row.step.status === "completed") {
    return <span className="pe-1 text-muted-foreground tabular-nums">{row.percentage}</span>;
  }
  const hint = m(taskPercentageHint);
  return (
    <Tooltip>
      <TooltipTrigger render={<label className="flex shrink-0 items-center gap-1 tabular-nums" />}>
        <span className="w-14">
          <Input
            size="compact"
            inputMode="numeric"
            aria-label={row.step.text}
            aria-description={hint}
            defaultValue={row.manual ?? ""}
            placeholder={row.reported === undefined ? "…" : String(row.reported)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              if (event.key === "Escape") event.currentTarget.value = String(row.manual ?? "");
              event.currentTarget.blur();
            }}
            onBlur={(event) => {
              const field = event.currentTarget;
              const value = parseTaskPercentage(field.value);
              if (value === undefined) {
                field.setCustomValidity(hint);
                field.reportValidity();
                field.setCustomValidity("");
                field.value = String(row.manual ?? "");
                return;
              }
              field.value = String(value ?? "");
              if (value === (row.manual ?? null)) return;
              void persistClientSettingsUpdate((current) => ({
                ...current,
                taskPercentageOverrides: setTaskPercentage(
                  current.taskPercentageOverrides,
                  row.key,
                  value,
                ),
              })).catch(() => {
                field.value = String(row.manual ?? "");
                toastManager.add({
                  type: "error",
                  title: m(msg("An error occurred.")),
                  description: row.step.text,
                });
              });
            }}
          />
        </span>
        %
      </TooltipTrigger>
      <TooltipPopup>{hint}</TooltipPopup>
    </Tooltip>
  );
}

function TaskChecklist({
  progress,
  environmentId,
  surface,
}: {
  progress: TaskProgress;
  environmentId: EnvironmentId;
  surface: "composer" | "compact" | "full";
}) {
  const [open, setOpen] = useState<boolean>();
  const [showCompleted, setShowCompleted] = useState(false);
  const expanded = open ?? surface === "full";
  const showPercent = useClientSettings((settings) => settings.showTaskPercentage);
  const overrides = useClientSettings((settings) => settings.taskPercentageOverrides);
  const labels = taskProgressLabels(
    progress,
    expanded,
    showPercent,
    useMessages(),
    environmentId,
    overrides,
    showCompleted,
  );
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
          {labels.currentPercent && <span className="tabular-nums">{labels.currentPercent}</span>}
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
          aria-pressed={showPercent}
          onClick={() => {
            if (!showPercent) setOpen(true);
            void updateClientSettings({ showTaskPercentage: !showPercent });
          }}
        >
          <PercentIcon />
        </Button>
      </div>
      {composer && (
        <div
          role="progressbar"
          aria-label={labels.title}
          aria-valuenow={labels.percent}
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
                {showPercent && <TaskPercentage key={`${row.key}:${row.manual}`} row={row} />}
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
      )}
    </div>
  );
}

export function ThreadTaskStrip({
  progress,
  environmentId,
}: {
  progress: TaskProgress;
  environmentId: EnvironmentId;
}) {
  return (
    <div className="mb-2 overflow-hidden rounded-xl bg-card ring-1 ring-border/70 ring-inset">
      <TaskChecklist progress={progress} environmentId={environmentId} surface="composer" />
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
      <TaskChecklist
        progress={progress}
        environmentId={environmentId}
        surface={compact ? "compact" : "full"}
      />
    </ThreadDetailsSection>
  );
}
