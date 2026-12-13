import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ScheduledTask,
  WorkflowRun,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  AlarmClockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  ClockIcon,
  PlusIcon,
  SearchIcon,
  UserRoundIcon,
  WebhookIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useClientSettings } from "../../../hooks/useSettings";
import { cn } from "../../../lib/utils";
import { environmentAtomList, environmentIdsKey } from "../../../state/environmentAtomList";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../../state/environments";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { ScheduledRelativeLabel } from "../../settings/ScheduledRelativeLabel";
import { ScheduledTaskEditorDialog } from "../../settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../../settings/SettingsScopeContext";
import { scheduleLabel, type DraftState } from "../../settings/scheduledTasksSettings.logic";
import { Switch } from "../../ui/switch";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useWorkflowEnvironmentIds } from "../../workflows/useWorkflowEnvironmentIds";
import {
  CapyBadge,
  CapyCard,
  CapyEmpty,
  CapyFilterChip,
  CapyGroup,
  CapyIconButton,
  CapyPageHeader,
  CapyPageShell,
  CapyScroll,
  CapySegmented,
  CapyToolbar,
} from "../CapyPage";
import { AUTOMATION_TEMPLATES, type AutomationTemplate } from "./automationTemplates";

type AutomationsView = "mine" | "all" | "scheduled";

interface TaskEntry {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
}

interface WorkflowEntry {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly triggers: ReadonlyArray<string>;
  readonly lastRun: WorkflowRun | undefined;
}

interface EditorState {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly template?: Partial<DraftState>;
}

const scheduledTasksAtom = environmentAtomList(
  "capy-automations-scheduled-tasks",
  (environmentId) => serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

const NO_PERMISSION = Atom.make(false);
const EMPTY_SCOPE_SEARCH = {};
const ignoreScopeChange = () => {};

function useScheduledTasks(): { entries: TaskEntry[]; loading: boolean } {
  const connectedIds = useConnectedEnvironmentIds();
  const results = useAtomValue(scheduledTasksAtom(environmentIdsKey(connectedIds)));
  const entries: TaskEntry[] = [];
  let loading = false;
  results.forEach((result, index) => {
    const environmentId = connectedIds[index]!;
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) {
      if (result._tag !== "Failure") loading = true;
      return;
    }
    for (const task of data.tasks) entries.push({ environmentId, task, timeZone: data.timeZone });
  });
  return { entries, loading };
}

function useWorkflows(): WorkflowEntry[] {
  const workflowIds = useWorkflowEnvironmentIds();
  const results = useAtomValue(serverEnvironment.workflowsLiveAcross(JSON.stringify(workflowIds)));
  return results.flatMap(({ environmentId, result }) => {
    const snapshot: WorkflowRunsSnapshot | undefined = AsyncResult.getOrElse(
      result,
      () => undefined,
    );
    if (snapshot === undefined) return [];
    return snapshot.workflows.map((workflow) => ({
      environmentId,
      name: workflow.name,
      triggers: workflow.triggers,
      // Runs come newest first.
      lastRun: snapshot.runs.find((run) => run.workflow === workflow.name),
    }));
  });
}

function TaskStatusGlyph({ task }: { task: ScheduledTask }) {
  if (task.lastRunStatus === "running") {
    return <CircleDashedIcon className="size-3.5 animate-spin text-warning" />;
  }
  if (task.lastRunStatus === "failed") {
    return <CircleAlertIcon className="size-3.5 text-destructive" />;
  }
  if (task.schedule.type === "webhook") {
    return <WebhookIcon className="size-3.5 text-muted-foreground" />;
  }
  return <AlarmClockIcon className="size-3.5 text-muted-foreground" />;
}

function WorkflowStatusGlyph({ run }: { run: WorkflowRun | undefined }) {
  if (run === undefined) return <WorkflowIcon className="size-3.5 text-muted-foreground" />;
  if (run.status === "running" || run.status === "waiting") {
    return <CircleDashedIcon className="size-3.5 animate-spin text-warning" />;
  }
  if (run.status === "paused" || run.status === "stopped") {
    return <CircleAlertIcon className="size-3.5 text-destructive" />;
  }
  if (run.status === "completed") return <CircleCheckIcon className="size-3.5 text-success" />;
  return <WorkflowIcon className="size-3.5 text-muted-foreground" />;
}

/** A dense list row whose trailing controls sit beside, not inside, the clickable body. */
function AutomationRow({
  leading,
  children,
  meta,
  control,
  onOpen,
}: {
  leading: ReactNode;
  children: ReactNode;
  meta?: ReactNode;
  control?: ReactNode;
  onOpen: () => void;
}) {
  return (
    <div className="flex h-11 w-full min-w-0 items-center rounded-md pr-4 text-ui hover:bg-accent">
      <button
        type="button"
        onClick={onOpen}
        className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-md pl-8 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="flex shrink-0 items-center">{leading}</span>
        <span className="flex min-w-0 flex-1 items-center gap-2.5">{children}</span>
        {meta ? (
          <span className="flex shrink-0 items-center gap-2 pr-2 text-xs text-muted-foreground">
            {meta}
          </span>
        ) : null}
      </button>
      {control ? <span className="flex shrink-0 items-center">{control}</span> : null}
    </div>
  );
}

function ScheduledTaskRow({ entry, onOpen }: { entry: TaskEntry; onOpen: () => void }) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { environmentId, task, timeZone } = entry;
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "capy automation enabled",
  });
  const [busy, setBusy] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const setEnabled = async (enabled: boolean) => {
    setBusy(true);
    const result = await toggle({ environmentId, input: { id: task.id, enabled } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update automation`,
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  return (
    <AutomationRow
      onOpen={onOpen}
      leading={<TaskStatusGlyph task={task} />}
      meta={
        <>
          <CapyBadge icon={isWebhook ? WebhookIcon : ClockIcon}>
            {scheduleLabel(
              task.schedule,
              timestampFormat,
              timeZone,
              task.nextRunAt,
              messages,
              locale,
            )}
          </CapyBadge>
          <span className="w-32 truncate text-right">
            {task.blockedByPolicy !== undefined ? (
              task.blockedByPolicy
            ) : !task.enabled ? (
              gt`Paused`
            ) : isWebhook ? (
              gt`Listening`
            ) : task.nextRunAt ? (
              <ScheduledRelativeLabel value={task.nextRunAt} />
            ) : (
              gt`Not scheduled`
            )}
          </span>
        </>
      }
      control={
        <Switch
          size="sm"
          checked={task.enabled}
          disabled={busy || !canOperate}
          aria-label={gt`Enable ${{ title: task.title }}`}
          onCheckedChange={(checked) => void setEnabled(checked)}
        />
      }
    >
      <span className="shrink-0 truncate text-foreground">{task.title}</span>
      <span className="truncate text-muted-foreground">{task.prompt}</span>
      {task.lastRunStatus === "failed" ? (
        <span className="shrink-0 text-xs text-destructive">{gt`Last run failed`}</span>
      ) : null}
    </AutomationRow>
  );
}

function WorkflowRow({ entry, onOpen }: { entry: WorkflowEntry; onOpen: () => void }) {
  const gt = useGT();
  const runStatusLabel = (status: WorkflowRun["status"]) => {
    switch (status) {
      case "running":
        return gt`Running`;
      case "waiting":
        return gt`Waiting`;
      case "paused":
        return gt`Paused`;
      case "completed":
        return gt`Completed`;
      case "stopped":
        return gt`Stopped`;
      case "skipped":
        return gt`Skipped`;
      case "cancelled":
        return gt`Cancelled`;
    }
  };
  return (
    <AutomationRow
      onOpen={onOpen}
      leading={<WorkflowStatusGlyph run={entry.lastRun} />}
      meta={
        <>
          {entry.triggers.length === 0 ? (
            <CapyBadge icon={WorkflowIcon}>{gt`Manual`}</CapyBadge>
          ) : (
            entry.triggers.map((trigger) => (
              <CapyBadge
                key={trigger}
                icon={trigger.startsWith("webhook") ? WebhookIcon : ClockIcon}
              >
                {trigger}
              </CapyBadge>
            ))
          )}
          <span className="w-32 truncate text-right">
            {entry.lastRun ? runStatusLabel(entry.lastRun.status) : gt`Never ran`}
          </span>
        </>
      }
    >
      <span className="shrink-0 truncate text-foreground">{entry.name}</span>
      {entry.lastRun ? (
        <span className="truncate text-muted-foreground">{entry.lastRun.title}</span>
      ) : null}
    </AutomationRow>
  );
}

function TemplateBadges({ template }: { template: AutomationTemplate }) {
  const gt = useGT();
  const integration: Record<AutomationTemplate["trigger"], [LucideIcon, string]> = {
    schedule: [ClockIcon, gt`Schedule`],
    webhook: [WebhookIcon, gt`Webhook`],
    slack: [template.icon, gt`Slack`],
    linear: [template.icon, gt`Linear`],
    sentry: [template.icon, gt`Sentry`],
  };
  const [Icon, label] = integration[template.trigger];
  return (
    <>
      <CapyBadge icon={Icon}>{label}</CapyBadge>
      {template.draft ? null : <CapyBadge>{gt`Coming soon`}</CapyBadge>}
    </>
  );
}

/** Capy's Automations page, backed by T3's scheduled tasks and workflows. */
export function AutomationsPage() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { entries: tasks, loading } = useScheduledTasks();
  const workflows = useWorkflows();
  const [view, setView] = useState<AutomationsView>("mine");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<EditorState | null>(null);

  const creationEnvironmentId =
    primaryEnvironmentId !== null && connectedIds.includes(primaryEnvironmentId)
      ? primaryEnvironmentId
      : (connectedIds[0] ?? null);
  const canCreate = useAtomValue(
    creationEnvironmentId === null
      ? NO_PERMISSION
      : serverEnvironment.upsertScheduledTask.permissionAtom(creationEnvironmentId),
  );
  const openCreate = (template?: Partial<DraftState>) => {
    if (creationEnvironmentId === null || !canCreate) {
      void navigate({ to: "/settings/scheduled-tasks" });
      return;
    }
    setEditor({
      environmentId: creationEnvironmentId,
      task: null,
      ...(template ? { template } : {}),
    });
  };

  const normalizedQuery = query.trim().toLowerCase();
  const matches = (...values: ReadonlyArray<string>) =>
    normalizedQuery === "" || values.some((value) => value.toLowerCase().includes(normalizedQuery));
  const visibleTasks = tasks
    .filter(({ task }) => view !== "mine" || task.createdBy === "user")
    .filter(({ task }) => matches(task.title, task.prompt))
    .toSorted((a, b) => a.task.title.localeCompare(b.task.title));
  const visibleWorkflows =
    view === "scheduled"
      ? []
      : workflows
          .filter((entry) => matches(entry.name, ...entry.triggers))
          .toSorted((a, b) => a.name.localeCompare(b.name));
  const empty = visibleTasks.length === 0 && visibleWorkflows.length === 0;

  const templates = AUTOMATION_TEMPLATES.filter((template) =>
    matches(messages(template.title), messages(template.description)),
  );

  return (
    <CapyPageShell>
      <CapyPageHeader
        title={gt`Automations`}
        actions={
          <>
            <CapyIconButton
              label={gt`Search automations`}
              icon={SearchIcon}
              active={searchOpen}
              onClick={() => setSearchOpen((value) => !value)}
            />
            <CapyIconButton
              label={gt`New automation`}
              icon={PlusIcon}
              onClick={() => openCreate()}
            />
          </>
        }
      />
      <CapyToolbar>
        <CapySegmented<AutomationsView>
          value={view}
          onChange={setView}
          options={[
            { value: "mine", label: gt`My automations` },
            { value: "all", label: gt`All automations` },
            { value: "scheduled", label: gt`Scheduled` },
          ]}
        />
        {searchOpen ? (
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={gt`Search automations`}
            className="h-8 rounded-md border border-border bg-card px-3 text-ui outline-none focus:ring-1 focus:ring-ring focus:ring-inset"
          />
        ) : null}
        {view === "mine" ? (
          <CapyFilterChip
            icon={UserRoundIcon}
            field={gt`Creator`}
            operator={gt`is`}
            value={gt`Me`}
            onRemove={() => setView("all")}
          />
        ) : null}
      </CapyToolbar>
      <CapyScroll>
        {empty ? (
          <CapyEmpty>
            {loading
              ? gt`Loading automations…`
              : normalizedQuery
                ? gt`No automations match`
                : gt`No automations yet`}
          </CapyEmpty>
        ) : null}
        {visibleTasks.length > 0 ? (
          <CapyGroup title={gt`Scheduled tasks`} count={visibleTasks.length}>
            {visibleTasks.map((entry) => (
              <ScheduledTaskRow
                key={`${entry.environmentId}:${entry.task.id}`}
                entry={entry}
                onOpen={() => setEditor({ environmentId: entry.environmentId, task: entry.task })}
              />
            ))}
          </CapyGroup>
        ) : null}
        {visibleWorkflows.length > 0 ? (
          <CapyGroup title={gt`Workflows`} count={visibleWorkflows.length}>
            {visibleWorkflows.map((entry) => (
              <WorkflowRow
                key={`${entry.environmentId}:${entry.name}`}
                entry={entry}
                onOpen={() =>
                  void navigate({ to: "/workflows", search: { env: entry.environmentId } })
                }
              />
            ))}
          </CapyGroup>
        ) : null}
        {templates.length > 0 ? (
          <CapyGroup title={gt`Templates`} count={templates.length} collapsible={false}>
            <div className={cn("grid grid-cols-1 gap-2 pt-1 md:grid-cols-2")}>
              {templates.map((template) => {
                const draft = template.draft;
                return (
                  <CapyCard
                    key={template.id}
                    muted={draft === undefined}
                    icon={<template.icon className="size-3.5 text-muted-foreground" />}
                    title={messages(template.title)}
                    description={messages(template.description)}
                    footer={<TemplateBadges template={template} />}
                    {...(draft
                      ? {
                          onClick: () =>
                            openCreate({
                              ...draft,
                              title: messages(template.title),
                              prompt: messages(template.prompt),
                            }),
                        }
                      : {})}
                  />
                );
              })}
            </div>
          </CapyGroup>
        ) : null}
      </CapyScroll>
      {editor ? (
        <SettingsScopeProvider search={EMPTY_SCOPE_SEARCH} onChange={ignoreScopeChange}>
          <ScheduledTaskEditorDialog
            key={`${editor.environmentId}:${editor.task?.id ?? "new"}`}
            initialEnvironmentId={editor.environmentId}
            task={editor.task}
            template={editor.template}
            onClose={() => setEditor(null)}
          />
        </SettingsScopeProvider>
      ) : null}
    </CapyPageShell>
  );
}
