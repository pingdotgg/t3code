import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ProjectId,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { useNavigation, useRoute } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  ActionRow,
  ChoiceRow,
  ConfirmRow,
  FieldRow,
  Note,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import {
  DEFAULT_SCHEDULE_DRAFT,
  describeSchedule,
  scheduleDraftFor,
  scheduleFromDraft,
  type ScheduleDraft,
  toggleWeekday,
  WEEKDAY_NAMES,
} from "./scheduledTaskForm.ts";

type Navigation = StackNavigationProp<SettingsRoutes>;

function failureText(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success") return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error
    ? (errorDisplayMessage(failure) ?? failure.message)
    : "The action could not be completed.";
}

const tasksAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} });

export function ScheduledTasksScreen() {
  const targets = useAtomValue(settingsTargetsAtom);
  return (
    <SettingsPage>
      {targets.length === 0 ? (
        <Note>Connect an environment to see its scheduled tasks.</Note>
      ) : null}
      {targets.map((target) => (
        <EnvironmentTasks key={target.environmentId} target={target} />
      ))}
    </SettingsPage>
  );
}

function lastRunLine(task: ScheduledTask): string | undefined {
  if (task.blockedByPolicy !== undefined) return task.blockedByPolicy;
  if (task.lastRunStatus === "failed")
    return `Last run failed${task.lastRunError ? `: ${task.lastRunError}` : ""}`;
  if (task.lastRunStatus === "running") return "Running now";
  if (!task.enabled) return "Paused";
  return task.nextRunAt === null
    ? undefined
    : `Next run ${new Date(task.nextRunAt).toLocaleString()}`;
}

function EnvironmentTasks(props: { readonly target: SettingsTarget }) {
  const navigation = useNavigation<Navigation>();
  const result = useAtomValue(tasksAtom(props.target.environmentId));
  const canOperate = useEnvironmentScope(props.target.environmentId, AuthOrchestrationOperateScope);
  const tasks = AsyncResult.getOrElse(result, () => null)?.tasks ?? [];
  const footer =
    result._tag === "Failure"
      ? Cause.hasInterruptsOnly(result.cause)
        ? "The connection dropped before the tasks loaded."
        : "Could not load scheduled tasks."
      : result._tag === "Initial"
        ? "Loading…"
        : tasks.length === 0
          ? "No scheduled tasks yet."
          : undefined;
  return (
    <GroupedSection title={props.target.label} {...(footer === undefined ? {} : { footer })}>
      {tasks.map((task) => (
        <GroupedRow
          key={task.id}
          icon={task.schedule.type === "webhook" ? "link" : "clock"}
          title={task.title}
          subtitle={[describeSchedule(task.schedule), lastRunLine(task)].filter(Boolean).join("\n")}
          chevron
          onPress={() =>
            navigation.push("ScheduledTask", {
              environmentId: props.target.environmentId,
              taskId: task.id,
            })
          }
        />
      ))}
      {canOperate ? (
        <ActionRow
          icon="plus"
          title="New scheduled task"
          onPress={() =>
            navigation.push("ScheduledTask", {
              environmentId: props.target.environmentId,
              taskId: null,
            })
          }
        />
      ) : null}
    </GroupedSection>
  );
}

export function ScheduledTaskScreen() {
  const { environmentId, taskId } = useRoute().params as SettingsRoutes["ScheduledTask"];
  const result = useAtomValue(tasksAtom(environmentId));
  const data = AsyncResult.getOrElse(result, () => null);
  if (data === null) {
    return (
      <SettingsPage>
        <Note>{result._tag === "Failure" ? "Could not load scheduled tasks." : "Loading…"}</Note>
      </SettingsPage>
    );
  }
  const task = taskId === null ? null : (data.tasks.find((entry) => entry.id === taskId) ?? null);
  if (taskId !== null && task === null) {
    return (
      <SettingsPage>
        <Note>This task no longer exists.</Note>
      </SettingsPage>
    );
  }
  return (
    <ScheduledTaskEditor
      key={task?.updatedAt ?? "new"}
      environmentId={environmentId}
      task={task}
      timeZone={data.timeZone}
    />
  );
}

function ScheduledTaskEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly timeZone: string | undefined;
}) {
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const { environmentId, task } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) =>
      project.environmentId === environmentId &&
      (project.archivedAt == null || project.id === task?.projectId),
  );
  const [title, setTitle] = useState(task?.title ?? "");
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  const [projectId, setProjectId] = useState<string | null>(
    task?.projectId ?? projects[0]?.id ?? null,
  );
  const [schedule, setSchedule] = useState<ScheduleDraft | null>(
    task === null ? DEFAULT_SCHEDULE_DRAFT : scheduleDraftFor(task.schedule),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modelSelection = task?.modelSelection ?? config?.settings.defaultModelSelection ?? null;
  const disabled = !canOperate || pending;

  const run = async (action: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (pending) return false;
    setPending(true);
    setError(null);
    const result = await action();
    setPending(false);
    setError(failureText(result));
    return result._tag === "Success";
  };

  const save = () => {
    const trimmedTitle = title.trim();
    const trimmedPrompt = prompt.trim();
    if (trimmedTitle === "" || trimmedPrompt === "") {
      setError("Give the task a title and a prompt.");
      return;
    }
    if (projectId === null) {
      setError("Pick a project.");
      return;
    }
    if (modelSelection === null) {
      setError("Set a default model in web or desktop Settings first.");
      return;
    }
    const planned =
      schedule === null
        ? task === null || task.schedule.type === "webhook"
          ? null
          : { schedule: task.schedule }
        : scheduleFromDraft(schedule);
    if (planned === null) {
      setError("Edit webhook tasks in web or desktop Settings.");
      return;
    }
    if ("error" in planned) {
      setError(planned.error);
      return;
    }
    void run(() =>
      runAtomCommand(appAtomRegistry, serverEnvironment.upsertScheduledTask, {
        environmentId,
        input: {
          ...(task === null ? {} : { id: task.id, requireExisting: true }),
          title: trimmedTitle,
          prompt: trimmedPrompt,
          enabled: task?.enabled ?? true,
          schedule: planned.schedule,
          projectId: ProjectId.make(projectId),
          workspaceStrategy: task?.workspaceStrategy ?? { type: "root" },
          modelSelection,
          runtimeMode:
            task?.runtimeMode ?? config?.settings.defaultRuntimeMode ?? "approval-required",
          interactionMode: task?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
        },
      }),
    ).then((saved) => {
      if (saved) navigation.goBack();
    });
  };

  const webhook = task?.schedule.type === "webhook";

  return (
    <SettingsPage>
      {canOperate ? null : (
        <Note>This connection can view scheduled tasks but can't change them.</Note>
      )}
      <GroupedSection title="Task">
        <FieldRow placeholder="Title" defaultValue={title} onChange={setTitle} />
        <FieldRow placeholder="Prompt" defaultValue={prompt} multiline onChange={setPrompt} />
      </GroupedSection>
      <GroupedSection title="Project">
        {projects.length === 0 ? <TextBlock lines={["This environment has no projects."]} /> : null}
        {projects.map((project) => (
          <ChoiceRow
            key={project.id}
            title={project.title}
            description={project.workspaceRoot}
            selected={project.id === projectId}
            disabled={disabled}
            onPress={() => setProjectId(project.id)}
          />
        ))}
      </GroupedSection>
      {schedule === null ? (
        <GroupedSection
          title="Schedule"
          footer={
            webhook
              ? "Webhook settings are not available here yet. Edit them in web or desktop Settings."
              : "One-time schedules keep their time here."
          }
        >
          {task === null ? null : <TextBlock lines={[describeSchedule(task.schedule)]} />}
        </GroupedSection>
      ) : (
        <GroupedSection
          title="Schedule"
          {...(props.timeZone === undefined ? {} : { footer: `Times are in ${props.timeZone}.` })}
        >
          <ChoiceRow
            title="At a time of day"
            selected={schedule.mode === "fixed_time"}
            disabled={disabled}
            onPress={() => {
              if (schedule.mode !== "fixed_time") setSchedule(DEFAULT_SCHEDULE_DRAFT);
            }}
          />
          <ChoiceRow
            title="Every few minutes"
            selected={schedule.mode === "interval"}
            disabled={disabled}
            onPress={() => {
              if (schedule.mode !== "interval")
                setSchedule({ mode: "interval", intervalMinutes: "15" });
            }}
          />
          {schedule.mode === "fixed_time" ? (
            <>
              <FieldRow
                key="time"
                placeholder="HH:MM"
                defaultValue={schedule.timeOfDay}
                onChange={(timeOfDay) => setSchedule({ ...schedule, timeOfDay })}
              />
              <View
                layout={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 8,
                  paddingBottom: 12,
                }}
              >
                {WEEKDAY_NAMES.map((name, day) => {
                  const on = schedule.weekdays.includes(day);
                  return (
                    <Pressable
                      key={name}
                      onPress={() => {
                        if (disabled) return;
                        setSchedule({
                          ...schedule,
                          weekdays: toggleWeekday(schedule.weekdays, day),
                        });
                      }}
                      layout={{
                        width: 40,
                        height: 32,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                      style={{ background: on ? theme.primary : theme.screen, cornerRadius: 16 }}
                    >
                      <Text fontSize={13} color={on ? theme.primaryForeground : theme.secondary}>
                        {name}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </>
          ) : (
            <FieldRow
              key="interval"
              placeholder="Minutes"
              defaultValue={schedule.intervalMinutes}
              onChange={(intervalMinutes) => setSchedule({ mode: "interval", intervalMinutes })}
            />
          )}
        </GroupedSection>
      )}
      <GroupedSection footer="New tasks run in the project's root checkout with the environment's default model and permissions. Change those in web or desktop Settings.">
        <ActionRow
          icon="checkmark.circle"
          title={task === null ? "Create task" : "Save changes"}
          busyTitle="Saving…"
          busy={pending}
          disabled={!canOperate || (webhook && schedule === null)}
          onPress={save}
        />
      </GroupedSection>
      {task === null ? null : (
        <GroupedSection>
          <ToggleRow
            title="Enabled"
            value={task.enabled}
            disabled={disabled}
            onChange={(enabled) =>
              void run(() =>
                runAtomCommand(appAtomRegistry, serverEnvironment.setScheduledTaskEnabled, {
                  environmentId,
                  input: { id: task.id, enabled },
                }),
              )
            }
          />
          <ActionRow
            icon="play.circle"
            title="Run now"
            disabled={disabled}
            onPress={() =>
              void run(() =>
                runAtomCommand(appAtomRegistry, serverEnvironment.runScheduledTaskNow, {
                  environmentId,
                  input: { id: task.id },
                }),
              )
            }
          />
          <ConfirmRow
            icon="trash"
            title="Delete task"
            confirmTitle="Tap again to delete this task"
            destructive
            disabled={disabled}
            onConfirm={() =>
              void run(() =>
                runAtomCommand(appAtomRegistry, serverEnvironment.deleteScheduledTask, {
                  environmentId,
                  input: { id: task.id },
                }),
              ).then((deleted) => {
                if (deleted) navigation.goBack();
              })
            }
          />
        </GroupedSection>
      )}
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}
