import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useMessages } from "../../../../apps/web/src/i18n/messages.ts";
import {
  ArrowUpRightIcon,
  CheckIcon,
  FileTextIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  Settings2Icon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type FormEvent, type KeyboardEvent, useMemo, useState } from "react";

import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { ScheduledRelativeLabel } from "../../../../apps/web/src/components/settings/ScheduledRelativeLabel.tsx";
import { scheduleLabel } from "../../../../apps/web/src/components/settings/scheduledTasksSettings.logic.ts";
import { stackedThreadToast, toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import {
  Tooltip,
  TooltipPopup,
  TooltipTrigger,
} from "../../../../apps/web/src/components/ui/tooltip.tsx";
import {
  useClientSettings,
  useEnvironmentSettings,
} from "../../../../apps/web/src/hooks/useSettings.ts";
import { cn } from "../../../../apps/web/src/lib/utils.ts";
import { useProjects } from "../../../../apps/web/src/state/entities.ts";
import {
  useEnvironment,
  useEnvironmentProviders,
} from "../../../../apps/web/src/state/environments.ts";
import {
  EMPTY_SERVER_PROVIDERS,
  serverEnvironment,
} from "../../../../apps/web/src/state/server.ts";
import {
  readEnvironmentScope,
  useEnvironmentScope,
} from "../../../../apps/web/src/state/session.ts";
import { useAtomCommand } from "../../../../apps/web/src/state/use-atom-command.ts";
import { formatDateTimeTimestamp } from "../../../../apps/web/src/timestampFormat.ts";
import {
  buildPresetSchedule,
  deriveScheduleTitle,
  isFinishedOnceSchedule,
  type SidebarSchedulePreset,
  sortSidebarSchedules,
} from "./sidebarSchedules.logic.ts";

type ScheduleFilter = "all" | "active" | "paused";

const STATUS_DOT_CLASS: Record<ScheduledTask["lastRunStatus"], string> = {
  never: "bg-muted-foreground/45",
  running: "bg-info",
  succeeded: "bg-success",
  failed: "bg-error",
};

export interface SidebarSchedulesSectionProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly timeZone?: string | undefined;
  readonly loading: boolean;
  readonly errorMessage: string | null;
  readonly className?: string;
}

/**
 * Live Schedules / Automations board embedded directly in the unified right sidebar:
 * 1-line quick-add with timing presets (Later/paused, In 1h, Tomorrow 9am, Daily 9am, Hourly)
 * plus one-click Run now, Pause/Resume, Open thread, inline Edit, and Delete.
 */
export function SidebarSchedulesSection(props: SidebarSchedulesSectionProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const environment = useEnvironment(props.environmentId);
  const envSettings = useEnvironmentSettings(props.environmentId);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const allProjects = useProjects();
  const providersByEnvironment = useEnvironmentProviders();
  const providers = providersByEnvironment.get(props.environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canUpsert = canOperate;
  const canRun = canOperate;

  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "sidebar schedule save",
  });
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "sidebar schedule toggle",
  });
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "sidebar schedule run now",
  });
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "sidebar schedule delete",
  });

  const [draftInput, setDraftInput] = useState("");
  const [draftDetails, setDraftDetails] = useState("");
  const [showDetails, setShowDetails] = useState(false);
  const [preset, setPreset] = useState<SidebarSchedulePreset>("later");
  const [draftProjectOverride, setDraftProjectOverride] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [filter, setFilter] = useState<ScheduleFilter>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editPrompt, setEditPrompt] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  const envProjects = useMemo(
    () =>
      allProjects.filter(
        (project) => project.environmentId === props.environmentId && project.archivedAt === null,
      ),
    [allProjects, props.environmentId],
  );

  const projectById = useMemo(() => {
    const map = new Map<ProjectId, (typeof envProjects)[number]>();
    for (const project of envProjects) map.set(project.id, project);
    return map;
  }, [envProjects]);

  const effectiveProjectId: ProjectId | null = useMemo(() => {
    if (draftProjectOverride !== null) {
      const matched = envProjects.find((project) => project.id === draftProjectOverride);
      if (matched) return matched.id;
    }
    if (props.projectId && projectById.has(props.projectId)) return props.projectId;
    return envProjects[0]?.id ?? null;
  }, [draftProjectOverride, envProjects, projectById, props.projectId]);

  const sortedTasks = useMemo(() => sortSidebarSchedules(props.tasks), [props.tasks]);
  const activeCount = useMemo(
    () => sortedTasks.filter((task) => task.enabled && !isFinishedOnceSchedule(task)).length,
    [sortedTasks],
  );
  const pausedCount = sortedTasks.filter((task) => !task.enabled).length;

  const visibleTasks = useMemo(() => {
    if (filter === "active") {
      return sortedTasks.filter((task) => task.enabled && !isFinishedOnceSchedule(task));
    }
    if (filter === "paused") return sortedTasks.filter((task) => !task.enabled);
    return sortedTasks;
  }, [filter, sortedTasks]);

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId },
    });
  };

  const openInSettings = (taskId?: ScheduledTask["id"]) => {
    void navigate({
      to: "/settings/scheduled-tasks",
      search: taskId
        ? { environmentId: props.environmentId, taskId }
        : { environmentId: props.environmentId },
    } as never);
  };

  const submitQuickAdd = async () => {
    const raw = draftInput.trim();
    if (!raw || saving || !canUpsert) return;
    if (!effectiveProjectId) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Open a project first`,
          description: gt`Add a project before creating a schedule.`,
        }),
      );
      return;
    }
    const project = projectById.get(effectiveProjectId) ?? null;
    const modelSelection = scheduledTaskDefaultModel(
      {
        settings: envSettings,
        providers,
        managedPolicy: environment?.serverConfig?.managedPolicy,
      },
      project,
    );
    if (!modelSelection) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`No model available`,
          description: gt`Configure a provider in Settings before scheduling prompts.`,
        }),
      );
      return;
    }

    const title = deriveScheduleTitle(raw);
    const details = draftDetails.trim();
    const prompt = details ? `${raw}\n\n${details}` : raw;
    const built = buildPresetSchedule(preset);
    const runtimeMode =
      clampManagedRuntimeMode(environment?.serverConfig?.managedPolicy, "full-access") ??
      "full-access";

    const input: ScheduledTaskUpsertInput = {
      title,
      prompt,
      enabled: built.enabled,
      schedule: built.schedule,
      projectId: effectiveProjectId,
      threadId: null,
      threadMode: "new_thread",
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      creationSource: "web",
    };

    setSaving(true);
    try {
      const result = await upsertTask({ environmentId: props.environmentId, input });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          reportFailure(gt`Couldn't save schedule`, squashAtomCommandFailure(result));
        }
        return;
      }
      setDraftInput("");
      setDraftDetails("");
      setShowDetails(false);
    } finally {
      setSaving(false);
    }
  };

  const handleQuickAddSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitQuickAdd();
  };

  const handleDetailsKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submitQuickAdd();
    }
  };

  const handleRunNow = async (task: ScheduledTask) => {
    if (
      busyTaskId !== null ||
      !canRun ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    setBusyTaskId(task.id);
    try {
      const result = await runTaskNow({
        environmentId: props.environmentId,
        input: { id: task.id },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          reportFailure(gt`Couldn't start schedule`, squashAtomCommandFailure(result));
        }
        return;
      }
      const threadId = result.value?.task.threadId ?? task.threadId;
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Started ${{ title: task.title }}`,
        }),
      );
      if (threadId) openThread(threadId);
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleToggleEnabled = async (task: ScheduledTask) => {
    if (
      busyTaskId !== null ||
      !canUpsert ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    setBusyTaskId(task.id);
    try {
      const result = await setTaskEnabled({
        environmentId: props.environmentId,
        input: { id: task.id, enabled: !task.enabled },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportFailure(gt`Couldn't update schedule`, squashAtomCommandFailure(result));
      }
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDelete = async (task: ScheduledTask) => {
    if (busyTaskId !== null || !canUpsert) return;
    setBusyTaskId(task.id);
    try {
      const result = await deleteTask({
        environmentId: props.environmentId,
        input: { id: task.id },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        reportFailure(gt`Couldn't delete schedule`, squashAtomCommandFailure(result));
      }
    } finally {
      setBusyTaskId(null);
    }
  };

  const startEdit = (task: ScheduledTask) => {
    setEditingId(task.id);
    setExpandedId(task.id);
    setEditTitle(task.title);
    setEditPrompt(task.prompt);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditTitle("");
    setEditPrompt("");
  };

  const saveEdit = async (task: ScheduledTask) => {
    const title = editTitle.trim();
    const prompt = editPrompt.trim();
    if (!title || !prompt || editSaving) return;
    setEditSaving(true);
    try {
      const result = await upsertTask({
        environmentId: props.environmentId,
        input: {
          id: task.id,
          requireExisting: true,
          title,
          prompt,
          enabled: task.enabled,
          schedule: task.schedule,
          projectId: task.projectId,
          threadId: task.threadId,
          ...(task.threadMode ? { threadMode: task.threadMode } : {}),
          workspaceStrategy: task.workspaceStrategy,
          modelSelection: task.modelSelection,
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
          creationSource: task.creationSource,
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          reportFailure(gt`Couldn't save schedule`, squashAtomCommandFailure(result));
        }
        return;
      }
      cancelEdit();
    } finally {
      setEditSaving(false);
    }
  };

  const presets: ReadonlyArray<{
    readonly id: SidebarSchedulePreset;
    readonly label: string;
  }> = [
    { id: "later", label: gt`Later` },
    { id: "in_1h", label: gt`In 1h` },
    { id: "tomorrow_9am", label: gt`Tomorrow 9am` },
    { id: "daily_9am", label: gt`Daily 9am` },
    { id: "hourly", label: gt`Hourly` },
  ];

  return (
    <section
      aria-label={gt`Schedules`}
      className={cn("flex min-h-0 flex-col gap-2", props.className)}
    >
      {/* Header: Schedules + All/Active/Paused filter + Settings link */}
      <div className="flex shrink-0 items-center justify-between gap-2 px-0.5">
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
            {gt`Schedules`}
          </span>
          {sortedTasks.length > 0 ? (
            <span className="font-mono text-[10px] text-muted-foreground/80">
              {sortedTasks.length}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1">
          {sortedTasks.length > 0 && activeCount > 0 && pausedCount > 0 ? (
            <div className="flex items-center gap-0.5">
              {(
                [
                  { id: "all", label: gt`All` },
                  { id: "active", label: gt`Active` },
                  { id: "paused", label: gt`Paused` },
                ] as const
              ).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setFilter(option.id)}
                  className={cn(
                    "rounded-full px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                    filter === option.id
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  onClick={() => openInSettings()}
                  aria-label={gt`Open schedule settings`}
                  className="rounded p-1 text-muted-foreground/80 transition-colors hover:bg-accent/60 hover:text-foreground"
                />
              }
            >
              <Settings2Icon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="left">{gt`Full schedule settings`}</TooltipPopup>
          </Tooltip>
        </div>
      </div>

      {/* Fast 1-line quick-add with one-tap timing presets */}
      {canUpsert ? (
        <form
          onSubmit={handleQuickAddSubmit}
          className="flex shrink-0 flex-col gap-1.5 rounded-lg border border-border/75 bg-card/70 px-2.5 py-2 transition-colors focus-within:border-border"
        >
          <div className="flex items-center gap-1.5">
            <input
              value={draftInput}
              onChange={(event) => setDraftInput(event.target.value)}
              disabled={saving}
              placeholder={
                preset === "later" ? gt`Save a prompt for later…` : gt`Schedule a prompt to run…`
              }
              className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            {envProjects.length > 0 ? (
              <select
                aria-label={gt`Schedule project`}
                value={effectiveProjectId ?? ""}
                onChange={(event) => setDraftProjectOverride(event.target.value)}
                disabled={saving}
                className="max-w-[92px] shrink-0 truncate rounded bg-accent/65 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground focus:outline-none"
              >
                {envProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.title}
                  </option>
                ))}
              </select>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    onClick={() => setShowDetails((current) => !current)}
                    aria-label={showDetails ? gt`Hide prompt details` : gt`Add prompt details`}
                    aria-pressed={showDetails}
                    className={cn(
                      "rounded p-1 transition-colors",
                      showDetails || draftDetails.trim().length > 0
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  />
                }
              >
                <FileTextIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                {showDetails ? gt`Hide details` : gt`Add extra instructions`}
              </TooltipPopup>
            </Tooltip>
            <button
              type="submit"
              disabled={saving || draftInput.trim().length === 0}
              aria-label={gt`Add schedule`}
              className="flex size-5 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-35"
            >
              <PlusIcon className="size-3.5" />
            </button>
          </div>

          {showDetails ? (
            <textarea
              value={draftDetails}
              onChange={(event) => setDraftDetails(event.target.value)}
              onKeyDown={handleDetailsKeyDown}
              disabled={saving}
              rows={2}
              placeholder={gt`Extra prompt instructions (optional)…`}
              className="w-full resize-none rounded border border-border/60 bg-background/70 px-2 py-1 text-[11px] leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-border focus:outline-none"
            />
          ) : null}

          <div className="flex items-center gap-1 overflow-x-auto overscroll-x-contain pt-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {presets.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => setPreset(option.id)}
                className={cn(
                  "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors",
                  preset === option.id
                    ? "border-primary/45 bg-primary/12 text-foreground"
                    : "border-transparent bg-accent/50 text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </form>
      ) : null}

      {/* Schedule list */}
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
        {props.loading && sortedTasks.length === 0 ? (
          <div className="px-1 py-3 text-xs text-muted-foreground">{gt`Loading schedules…`}</div>
        ) : props.errorMessage && sortedTasks.length === 0 ? (
          <div className="rounded-lg border border-error/40 bg-error/10 px-2.5 py-2 text-xs text-error-foreground">
            {props.errorMessage}
          </div>
        ) : visibleTasks.length === 0 ? (
          <div className="px-1 py-3 text-xs leading-relaxed text-muted-foreground">
            {sortedTasks.length > 0
              ? gt`No schedules in this filter.`
              : gt`Nothing scheduled yet. Add one above, or tell any chat "schedule this for tomorrow at 9am".`}
          </div>
        ) : (
          visibleTasks.map((task) => {
            const isExpanded = expandedId === task.id;
            const isEditing = editingId === task.id;
            const isBusy = busyTaskId === task.id;
            const projectTitle = projectById.get(task.projectId)?.title ?? null;
            const isFinished = isFinishedOnceSchedule(task);
            const dotClass = task.enabled
              ? STATUS_DOT_CLASS[task.lastRunStatus]
              : "bg-muted-foreground/35";

            if (isEditing) {
              return (
                <div
                  key={task.id}
                  className="flex flex-col gap-2 rounded-lg border border-info/50 bg-card/85 p-2.5 text-xs"
                >
                  <input
                    value={editTitle}
                    onChange={(event) => setEditTitle(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        cancelEdit();
                      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        void saveEdit(task);
                      }
                    }}
                    disabled={editSaving}
                    autoFocus
                    className="w-full rounded border border-border/70 bg-background px-2 py-1 text-xs font-medium text-foreground focus:border-info/60 focus:outline-none"
                  />
                  <textarea
                    value={editPrompt}
                    onChange={(event) => setEditPrompt(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        cancelEdit();
                      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        void saveEdit(task);
                      }
                    }}
                    disabled={editSaving}
                    rows={3}
                    className="w-full resize-none rounded border border-border/70 bg-background px-2 py-1.5 text-[11px] leading-relaxed text-foreground focus:border-info/60 focus:outline-none"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => openInSettings(task.id)}
                      className="text-[10.5px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      {gt`Timing & options…`}
                    </button>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={cancelEdit}
                        disabled={editSaving}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <XIcon className="size-3" />
                        <span>{gt`Cancel`}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void saveEdit(task)}
                        disabled={editSaving || !editTitle.trim() || !editPrompt.trim()}
                        className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-40"
                      >
                        <CheckIcon className="size-3" />
                        <span>{gt`Save`}</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={task.id}
                className={cn(
                  "group flex flex-col gap-0.5 rounded-md border px-2 py-1.5 text-xs transition-colors",
                  task.lastRunStatus === "failed"
                    ? "border-error/45 bg-error/[0.06]"
                    : isExpanded
                      ? "border-border bg-card/85"
                      : "border-border/55 bg-card/55 hover:border-border",
                )}
              >
                <div className="flex items-start gap-2">
                  <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", dotClass)} />
                  <button
                    type="button"
                    onClick={() => setExpandedId(isExpanded ? null : task.id)}
                    className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                  >
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span
                        className={cn(
                          "truncate leading-snug font-medium",
                          task.enabled ? "text-foreground" : "text-foreground/75",
                        )}
                      >
                        {task.title}
                      </span>
                      {projectTitle ? (
                        <span className="shrink-0 rounded bg-accent/70 px-1 text-[10px] font-medium text-muted-foreground">
                          {projectTitle}
                        </span>
                      ) : null}
                    </div>
                    <span className="truncate text-[10.5px] text-muted-foreground">
                      {task.blockedByPolicy !== undefined ? (
                        task.blockedByPolicy
                      ) : isFinished ? (
                        gt`Ran ${{
                          time: formatDateTimeTimestamp(
                            task.lastRunAt ??
                              (task.schedule.type === "once"
                                ? task.schedule.runAt
                                : task.updatedAt),
                            timestampFormat,
                          ),
                        }}`
                      ) : task.enabled ? (
                        <>
                          {scheduleLabel(
                            task.schedule,
                            timestampFormat,
                            props.timeZone,
                            task.nextRunAt,
                            m,
                          )}
                          {task.nextRunAt !== null ? (
                            <>
                              {" · "}
                              <T>
                                next <ScheduledRelativeLabel value={task.nextRunAt} />
                              </T>
                            </>
                          ) : null}
                        </>
                      ) : (
                        gt`Paused · click ▶ to run anytime`
                      )}
                    </span>
                  </button>

                  <div
                    className={cn(
                      "flex shrink-0 items-center gap-0.5 transition-opacity",
                      isExpanded
                        ? "opacity-100"
                        : "opacity-75 group-focus-within:opacity-100 group-hover:opacity-100",
                    )}
                  >
                    {canRun ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              disabled={isBusy || task.blockedByPolicy !== undefined}
                              onClick={() => void handleRunNow(task)}
                              aria-label={gt`Run ${{ title: task.title }} now`}
                              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-success-foreground disabled:opacity-40"
                            />
                          }
                        >
                          <PlayIcon className="size-3" />
                        </TooltipTrigger>
                        <TooltipPopup side="left">{gt`Run now`}</TooltipPopup>
                      </Tooltip>
                    ) : null}
                    {canUpsert && !isFinished ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleToggleEnabled(task)}
                              aria-label={
                                task.enabled
                                  ? gt`Pause ${{ title: task.title }}`
                                  : gt`Resume ${{ title: task.title }}`
                              }
                              className={cn(
                                "rounded p-1 transition-colors hover:bg-accent disabled:opacity-40",
                                task.enabled
                                  ? "text-muted-foreground hover:text-foreground"
                                  : "text-amber-500 hover:text-amber-600",
                              )}
                            />
                          }
                        >
                          {task.enabled ? (
                            <PauseIcon className="size-3" />
                          ) : (
                            <CheckIcon className="size-3" />
                          )}
                        </TooltipTrigger>
                        <TooltipPopup side="left">
                          {task.enabled ? gt`Pause schedule` : gt`Enable schedule`}
                        </TooltipPopup>
                      </Tooltip>
                    ) : null}
                    {task.threadId ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              onClick={() => openThread(task.threadId!)}
                              aria-label={gt`Open thread for ${{ title: task.title }}`}
                              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-info-foreground"
                            />
                          }
                        >
                          <ArrowUpRightIcon className="size-3.5" />
                        </TooltipTrigger>
                        <TooltipPopup side="left">{gt`Open thread`}</TooltipPopup>
                      </Tooltip>
                    ) : null}
                  </div>
                </div>

                {isExpanded ? (
                  <div className="flex flex-col gap-1.5 pl-3.5 pt-1">
                    {task.lastRunError ? (
                      <p className="rounded bg-error/12 px-2 py-1 text-[11px] text-error-foreground">
                        {task.lastRunError}
                      </p>
                    ) : null}
                    <p className="text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
                      {task.prompt}
                    </p>
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => openInSettings(task.id)}
                        className="text-[10.5px] text-muted-foreground hover:text-foreground hover:underline"
                      >
                        {gt`Timing & options…`}
                      </button>
                      {canUpsert ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => startEdit(task)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <PencilIcon className="size-2.5" />
                            <span>{gt`Edit`}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDelete(task)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-error-foreground disabled:opacity-40"
                          >
                            <Trash2Icon className="size-2.5" />
                            <span>{gt`Delete`}</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
