import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  removeWebhookFilterDraft,
  WEBHOOK_FILTER_OPS,
  type WebhookFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { webhookAddress } from "@t3tools/client-runtime/webhook-address";
import {
  AuthOrchestrationOperateScope,
  clampManagedRuntimeMode,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_WEBHOOK_FILTERS,
  ProjectId,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigation, useRoute } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { Text, TextInput, View } from "react-nitro-renderer";

import { type MessageResolver, useLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, pickDate, showAlert } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, Note, SettingsPage, Switch, TextBlock } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import {
  DAYS,
  DEFAULT_SCHEDULE,
  describeSchedule,
  formatNextScheduledTaskRun,
  formatRunAtDate,
  formatRunAtTime,
  nextWholeHour,
  parseIntervalMinutes,
  scheduleDraftForTask,
  scheduleFromDraft,
  type ScheduleDraft,
  toggleWeekday,
  weekdayLabel,
} from "./scheduledTaskForm.ts";

type Navigation = StackNavigationProp<SettingsRoutes>;

const tasksAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} });

/** apps/mobile's failure alert: interrupted commands stay quiet. */
function alertFailure(title: string, result: AtomCommandResult<unknown, unknown>): void {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    void showAlert(title, String(squashAtomCommandFailure(result)));
  }
}

export function ScheduledTasksScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <SettingsPage>
      {targets.length === 0 ? (
        <Note>{m(msg("Connect an environment to view and create scheduled tasks."))}</Note>
      ) : null}
      {targets.map((target) => (
        <EnvironmentTasks key={target.environmentId} target={target} now={now} />
      ))}
    </SettingsPage>
  );
}

function taskSummary(
  task: ScheduledTask,
  timeZone: string | undefined,
  now: number,
  resolve: MessageResolver,
  locale: string,
): string {
  const schedule = describeSchedule(task, timeZone, resolve, locale);
  if (!task.enabled) return resolve(msg("{schedule} · Paused", { schedule }));
  return task.nextRunAt
    ? resolve(
        msg("{schedule} · {nextRun}", {
          schedule,
          nextRun: formatNextScheduledTaskRun(task.nextRunAt, now, resolve),
        }),
      )
    : schedule;
}

function EnvironmentTasks(props: { readonly target: SettingsTarget; readonly now: number }) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const environmentId = props.target.environmentId;
  const result = useAtomValue(tasksAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const data = AsyncResult.getOrElse(result, () => null);
  const tasks = data?.tasks ?? [];
  const status =
    result._tag === "Failure"
      ? Cause.hasInterruptsOnly(result.cause)
        ? m(msg("The connection dropped before the tasks loaded."))
        : m(msg("Could not load scheduled tasks."))
      : data === null
        ? m(msg("Loading tasks…"))
        : tasks.length === 0
          ? m(msg("No scheduled tasks yet."))
          : null;

  const act = async (task: ScheduledTask, action: "run" | "toggle" | "delete") => {
    const input = { id: task.id };
    const outcome =
      action === "run"
        ? await runAtomCommand(appAtomRegistry, serverEnvironment.runScheduledTaskNow, {
            environmentId,
            input,
          })
        : action === "toggle"
          ? await runAtomCommand(appAtomRegistry, serverEnvironment.setScheduledTaskEnabled, {
              environmentId,
              input: { ...input, enabled: !task.enabled },
            })
          : await runAtomCommand(appAtomRegistry, serverEnvironment.deleteScheduledTask, {
              environmentId,
              input,
            });
    alertFailure(
      action === "run"
        ? m(msg("Could not run task"))
        : action === "toggle"
          ? m(msg("Could not update task"))
          : m(msg("Could not delete task")),
      outcome,
    );
  };
  const edit = (task: ScheduledTask) =>
    navigation.push("ScheduledTask", { environmentId, taskId: task.id });

  return (
    <GroupedSection title={props.target.label}>
      {status === null ? null : (
        <TextBlock
          key="status"
          lines={[status]}
          {...(result._tag === "Failure" ? { tone: "danger" as const } : {})}
        />
      )}
      {tasks.map((task) => (
        <View
          key={task.id}
          layout={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 4,
            paddingLeft: 18,
            paddingRight: 10,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <Pressable onPress={() => edit(task)} layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={17} color={theme.foreground} numberOfLines={1}>
              {task.title}
            </Text>
            <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
              {taskSummary(task, data?.timeZone, props.now, m, locale)}
            </Text>
            {task.blockedByPolicy ? (
              <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
                {task.blockedByPolicy}
              </Text>
            ) : null}
            {task.lastRunError ? (
              <Text fontSize={14} color={theme.danger} numberOfLines={2}>
                {m(msg("Last run failed: {error}", { error: task.lastRunError }))}
              </Text>
            ) : null}
          </Pressable>
          <EllipsisMenu
            accessibilityTitle={m(msg("Actions for {title}", { title: task.title }))}
            items={[
              { id: "edit", title: m(msg("Edit")) },
              {
                id: "toggle",
                title: task.enabled ? m(msg("Pause")) : m(msg("Resume")),
                disabled: !canOperate,
              },
              ...(task.schedule.type === "webhook"
                ? []
                : [{ id: "run", title: m(msg("Run now")), disabled: !canOperate }]),
              { id: "delete", title: m(msg("Delete")), destructive: true, disabled: !canOperate },
            ]}
            onSelect={(id) => {
              if (id === "edit") edit(task);
              else if (id === "delete") {
                void showAlert(m(msg("Delete task?")), task.title, [
                  { title: m(msg("Cancel")), style: "cancel" },
                  { title: m(msg("Delete")), style: "destructive" },
                ]).then((choice) => {
                  if (choice === 1) void act(task, "delete");
                });
              } else if (id === "toggle" || id === "run") void act(task, id);
            }}
          />
        </View>
      ))}
      {canOperate ? (
        <ActionRow
          key="new"
          icon="plus"
          title={m(msg("New scheduled task"))}
          onPress={() => navigation.push("ScheduledTask", { environmentId, taskId: null })}
        />
      ) : null}
    </GroupedSection>
  );
}

export function ScheduledTaskScreen() {
  const m = useMessages();
  const { environmentId, taskId } = useRoute().params as SettingsRoutes["ScheduledTask"];
  const result = useAtomValue(tasksAtom(environmentId));
  const data = AsyncResult.getOrElse(result, () => null);
  if (data === null) {
    return (
      <SettingsPage>
        <Note>
          {result._tag === "Failure"
            ? m(msg("Could not load scheduled tasks."))
            : m(msg("Loading tasks…"))}
        </Note>
      </SettingsPage>
    );
  }
  const task = taskId === null ? null : (data.tasks.find((entry) => entry.id === taskId) ?? null);
  if (taskId !== null && task === null) {
    return (
      <SettingsPage>
        <Note tone="danger">{m(msg("This task no longer exists."))}</Note>
      </SettingsPage>
    );
  }
  // Keyed by id, not updatedAt: a rotated URL or a toggle elsewhere must not wipe the draft.
  return (
    <ScheduledTaskEditor
      key={task?.id ?? "new"}
      environmentId={environmentId}
      task={task}
      timeZone={data.timeZone}
    />
  );
}

/** apps/mobile's FormField: a caption over an input inside a grouped card. */
function FormField(props: {
  readonly label: string;
  readonly defaultValue: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly multiline?: boolean;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={14} color={theme.secondary}>
        {props.label}
      </Text>
      <TextInput
        defaultValue={props.defaultValue}
        placeholder={props.placeholder ?? ""}
        multiline={props.multiline === true}
        onTextChanged={(change) => props.onChange(change.text)}
        onBeforeTextChange={(edit) => (props.disabled === true ? edit.text : edit.proposedText)}
        layout={props.multiline === true ? { minHeight: 96 } : { minHeight: 32 }}
      />
    </View>
  );
}

/** A label, its value, and a chevron; tapping opens a picker or a menu laid over it. */
function ValueRow(props: {
  readonly label: string;
  readonly value: string;
  readonly chevron: "down" | "right";
  readonly onPress?: () => void;
  readonly menu?: ReactNode;
  readonly disabled?: boolean;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 18,
        paddingRight: 18,
      }}
      style={{ opacity: disabled ? 0.5 : 1 }}
    >
      <Text fontSize={17} color={theme.foreground}>
        {props.label}
      </Text>
      <Text
        fontSize={15}
        color={theme.secondary}
        numberOfLines={1}
        textAlign="end"
        layout={{ flex: 1 }}
      >
        {props.value}
      </Text>
      <Icon
        name={props.chevron === "down" ? "chevron.down" : "chevron.right"}
        size={14}
        color={theme.tertiary}
      />
      {disabled ? null : props.menu}
    </View>
  );
  return props.onPress === undefined || disabled ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

function Caption(props: { readonly children: string; readonly tone?: "danger" }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      color={props.tone === "danger" ? theme.danger : theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 18, paddingRight: 18, paddingBottom: 12 }}
    >
      {props.children}
    </Text>
  );
}

function ScheduledTaskEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly timeZone: string | undefined;
}) {
  const m = useMessages();
  const locale = useLocale();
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
  // The editor opens once per task; these seed it and later edits stay in the draft.
  const [initialTask] = useState(task);
  const [title, setTitle] = useState(initialTask?.title ?? "");
  const [prompt, setPrompt] = useState(initialTask?.prompt ?? "");
  // Bumped when the form replaces the prompt, so the uncontrolled field shows the new text.
  const [promptRevision, setPromptRevision] = useState(0);
  const [projectId, setProjectId] = useState<string | null>(
    initialTask?.projectId ?? projects[0]?.id ?? null,
  );
  const [schedule, setSchedule] = useState<ScheduleDraft>(
    initialTask === null ? DEFAULT_SCHEDULE : scheduleDraftForTask(initialTask),
  );
  const [enabled, setEnabled] = useState(initialTask?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const submissionPending = useRef(false);
  const modelSelection = task?.modelSelection ?? config?.settings.defaultModelSelection ?? null;
  const disabled = !canOperate || saving;
  // Existing webhook tasks keep the option so they can still switch to a timer.
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true || task?.schedule.type === "once";
  const updateSchedule = (patch: Partial<ScheduleDraft>) =>
    setSchedule((current) => ({ ...current, ...patch }));

  const save = async () => {
    if (!canOperate || submissionPending.current || saving) return;
    // Preserve signatures edited on other clients by sending the task's current value.
    const planned = scheduleFromDraft(
      schedule.mode === "webhook" && task?.schedule.type === "webhook"
        ? { ...schedule, signature: task.schedule.signature }
        : schedule,
    );
    if (
      schedule.mode === "webhook" &&
      parseMaxDeliveryAge(schedule.maxDeliveryAgeMinutes) === undefined
    ) {
      void showAlert(
        m(msg("Invalid age limit")),
        m(
          msg("Enter whole minutes from 1 to {max}, or leave it blank.", {
            max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
          }),
        ),
      );
      return;
    }
    if (schedule.mode === "once" && !offersOnce) {
      void showAlert(
        m(msg("Once is not available here")),
        m(
          msg(
            "This environment runs an older {product}. Update it to schedule a one-time task, or pick another schedule.",
            { product: "T3 Code" },
          ),
        ),
      );
      return;
    }
    const parsedFilters = parseWebhookFilterDrafts(schedule.filters, m);
    if (schedule.mode === "webhook" && "error" in parsedFilters) {
      void showAlert(m(msg("Invalid filter")), parsedFilters.error);
      return;
    }
    if (schedule.mode === "webhook" && planned === null) {
      void showAlert(
        m(msg("Invalid webhook settings")),
        m(
          msg(
            "Each dedupe key must contain a valid request placeholder. The coalesce window must be whole seconds from 10 to 3600, or blank.",
          ),
        ),
      );
      return;
    }
    if (!title.trim() || !prompt.trim() || projectId === null || !modelSelection || !planned) {
      void showAlert(
        m(msg("Incomplete task")),
        m(msg("Add a name, prompt, project, model, valid schedule, and checkout path if needed.")),
      );
      return;
    }
    if (!projects.some((project) => project.id === projectId)) {
      void showAlert(
        m(msg("Project unavailable")),
        m(msg("Choose a project in this environment.")),
      );
      return;
    }
    const runtimeMode =
      task?.runtimeMode ?? config?.settings.defaultRuntimeMode ?? "approval-required";
    submissionPending.current = true;
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.upsertScheduledTask,
      {
        environmentId,
        input: {
          ...(task === null ? {} : { id: task.id, requireExisting: true }),
          title: title.trim(),
          prompt: prompt.trim(),
          enabled,
          schedule: planned,
          projectId: ProjectId.make(projectId),
          workspaceStrategy: task?.workspaceStrategy ?? { type: "root" },
          modelSelection,
          // Tasks have no mode picker; a mode above the administrator's ceiling is refused.
          runtimeMode: clampManagedRuntimeMode(config?.managedPolicy, runtimeMode) ?? runtimeMode,
          interactionMode: task?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
          creationSource: task?.creationSource ?? "mobile",
        },
      },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      alertFailure(m(msg("Could not save task")), result);
      return;
    }
    navigation.goBack();
  };

  const scheduleOptions = [
    { value: "fixed_time" as const, label: m(msg("At a time")) },
    // Older servers reject one-time schedules on save.
    ...(offersOnce || schedule.mode === "once"
      ? [
          {
            value: "once" as const,
            label: m(msg("Once", { $context: "one-time schedule option" })),
          },
        ]
      : []),
    { value: "interval" as const, label: m(msg("Interval")) },
    ...(webhookDenial === undefined || schedule.mode === "webhook"
      ? [{ value: "webhook" as const, label: m(msg("On webhook")) }]
      : []),
  ];
  const runAt = new Date(schedule.runAt);
  const intervalValid = parseIntervalMinutes(schedule.intervalMinutes) >= 1;

  return (
    <SettingsPage>
      {canOperate ? null : (
        <Note>{m(msg("This connection can view scheduled tasks but can't change them."))}</Note>
      )}
      <GroupedSection title={m(msg("Task", { $context: "section heading for a scheduled task" }))}>
        <FormField
          label={m(msg("Name"))}
          placeholder={m(msg("Check for issues"))}
          defaultValue={title}
          disabled={disabled}
          onChange={setTitle}
        />
        <FormField
          key={`prompt:${promptRevision}`}
          label={m(msg("Prompt"))}
          placeholder={m(msg("What should the agent do each time?"))}
          defaultValue={prompt}
          disabled={disabled}
          multiline
          onChange={setPrompt}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Project"))}>
        {projects.length === 0 ? <TextBlock lines={[m(msg("No projects available"))]} /> : null}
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
      <GroupedSection
        title={m(msg("Schedule", { $context: "noun, section heading" }))}
        {...(schedule.mode === "fixed_time"
          ? {
              footer: m(
                msg("Time uses the environment's time zone, which may differ from your phone's."),
              ),
            }
          : {})}
      >
        <View
          key="mode"
          layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12 }}
        >
          <SegmentedControl
            compact
            options={scheduleOptions}
            selected={schedule.mode}
            onSelect={(mode) => {
              if (disabled) return;
              if (mode === "webhook" && !prompt.trim()) {
                setPrompt(DEFAULT_WEBHOOK_PROMPT);
                setPromptRevision((revision) => revision + 1);
              }
              setSchedule((current) => ({
                ...current,
                mode,
                runAt:
                  mode === "once" && !current.runAt ? nextWholeHour(Date.now()) : current.runAt,
              }));
            }}
          />
        </View>
        {schedule.mode === "fixed_time" ? (
          <>
            <FormField
              key="time"
              label={m(msg("Time", { $context: "time of day" }))}
              placeholder="09:00"
              defaultValue={schedule.timeOfDay}
              disabled={disabled}
              onChange={(timeOfDay) => updateSchedule({ timeOfDay: timeOfDay.trim() })}
            />
            <View
              key="days"
              layout={{
                flexDirection: "row",
                justifyContent: "space-between",
                paddingLeft: 14,
                paddingRight: 14,
                paddingTop: 8,
                paddingBottom: 12,
              }}
            >
              {DAYS.map((day) => {
                const on = schedule.weekdays.includes(day);
                return (
                  <Pressable
                    key={day}
                    onPress={() => {
                      if (disabled) return;
                      setSchedule((current) => ({
                        ...current,
                        weekdays: toggleWeekday(current.weekdays, day),
                      }));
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
                      {weekdayLabel(day, locale)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </>
        ) : schedule.mode === "once" ? (
          <ValueRow
            key="runAt"
            label={m(msg("Date"))}
            value={
              Number.isNaN(runAt.getTime())
                ? ""
                : `${formatRunAtDate(runAt)}, ${formatRunAtTime(runAt)}`
            }
            chevron="right"
            disabled={disabled}
            onPress={() => {
              const now = new Date();
              void pickDate({
                title: m(msg("Date")),
                confirmText: m(msg("Done")),
                initial: Number.isNaN(runAt.getTime()) || runAt < now ? now : runAt,
                minimum: now,
              }).then((picked) => {
                if (picked !== undefined) updateSchedule({ runAt: picked });
              });
            }}
          />
        ) : schedule.mode === "interval" ? (
          <>
            <FormField
              key="interval"
              label={m(msg("Minutes between runs"))}
              defaultValue={schedule.intervalMinutes}
              disabled={disabled}
              onChange={(intervalMinutes) => updateSchedule({ intervalMinutes })}
            />
            {!intervalValid ? (
              <Caption key="interval-error" tone="danger">
                {m(msg("Intervals must be at least 1 minute. Update this interval before saving."))}
              </Caption>
            ) : task?.schedule.type === "interval" && task.schedule.everyMs < 60_000 ? (
              <Caption key="interval-legacy">
                {m(
                  msg(
                    "This task previously ran more than once per minute. Saving requires an interval of at least 1 minute.",
                  ),
                )}
              </Caption>
            ) : null}
          </>
        ) : webhookDenial !== undefined && enabled ? (
          <Caption key="webhook-denied">
            {m(
              msg("{reason} Switch the task to a timer, or turn it off, to save it.", {
                reason: webhookDenial,
              }),
            )}
          </Caption>
        ) : (
          <>
            <WebhookScheduleDetails
              key="webhook"
              environmentId={environmentId}
              task={task}
              signatureConfigured={schedule.signature !== null}
              disabled={disabled}
            />
            <Hairline key="max-age-separator" />
            <FormField
              key="max-age"
              label={m(msg("Skip requests older than (minutes)"))}
              placeholder={m(msg("Run every request"))}
              defaultValue={schedule.maxDeliveryAgeMinutes}
              disabled={disabled}
              onChange={(maxDeliveryAgeMinutes) => updateSchedule({ maxDeliveryAgeMinutes })}
            />
            <WebhookFilterRows
              key="filters"
              filters={schedule.filters}
              disabled={disabled}
              onChange={(update) =>
                setSchedule((current) => ({ ...current, filters: update(current.filters) }))
              }
            />
            <Hairline key="replay-separator" />
            <View key="replay">
              <FormField
                label={m(msg("Duplicate request key"))}
                placeholder="{{headers.delivery-id}}"
                defaultValue={schedule.replayKey}
                disabled={disabled}
                onChange={(replayKey) => updateSchedule({ replayKey })}
              />
              <Caption>{m(msg("Requests with the same key run only once within 7 days."))}</Caption>
            </View>
            <Hairline key="coalesce-key-separator" />
            <FormField
              key="coalesce-key"
              label={m(msg("Coalesce key template"))}
              placeholder="{{body.id}}"
              defaultValue={schedule.coalesceKey}
              disabled={disabled}
              onChange={(coalesceKey) => updateSchedule({ coalesceKey })}
            />
            <Hairline key="coalesce-window-separator" />
            <View key="coalesce-window">
              <FormField
                label={m(msg("Coalesce window (seconds, 10–3600)"))}
                placeholder="120"
                defaultValue={schedule.coalesceWindowSeconds}
                disabled={disabled}
                onChange={(coalesceWindowSeconds) => updateSchedule({ coalesceWindowSeconds })}
              />
              <Caption>
                {m(
                  msg(
                    "Coalescing runs the latest payload when the window from the first delivery closes. Empty keys run normally.",
                  ),
                )}
              </Caption>
            </View>
          </>
        )}
        <View
          key="enabled"
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            minHeight: 52,
            paddingLeft: 18,
            paddingRight: 18,
          }}
        >
          <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
            {m(msg("Enabled", { $context: "switch label, whether the task runs" }))}
          </Text>
          <Switch value={enabled} disabled={disabled} onChange={setEnabled} />
        </View>
      </GroupedSection>
      <GroupedSection
        footer={m(
          msg(
            "New tasks run in the project's root checkout with the environment's default model and permissions. Change those in web or desktop Settings.",
          ),
        )}
      >
        <ActionRow
          icon="checkmark.circle"
          title={task === null ? m(msg("Create task")) : m(msg("Save changes"))}
          busyTitle={m(msg("Saving…"))}
          busy={saving}
          disabled={
            !canOperate ||
            // The server refuses an enabled webhook task under this policy.
            (enabled && schedule.mode === "webhook" && webhookDenial !== undefined)
          }
          onPress={() => void save()}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

function WebhookScheduleDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly signatureConfigured: boolean;
  readonly disabled: boolean;
}) {
  const { environmentId, task } = props;
  const m = useMessages();
  const theme = useTheme();
  const [rotating, setRotating] = useState(false);
  const connection = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const webhook = task?.schedule.type === "webhook" ? task.webhook : undefined;
  const resolved = webhook ? webhookAddress(webhook, httpBaseUrl, m) : null;
  const rotate = async (id: ScheduledTask["id"]) => {
    const choice = await showAlert(
      m(msg("Rotate URL?")),
      m(msg("The current URL stops working immediately.")),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        {
          title: m(msg("Rotate", { $context: "verb, replace the webhook URL" })),
          style: "destructive",
        },
      ],
    );
    if (choice !== 1) return;
    setRotating(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.rotateScheduledTaskWebhookToken,
      { environmentId, input: { id } },
      { reportFailure: false },
    );
    setRotating(false);
    alertFailure(m(msg("Could not rotate URL")), result);
  };
  return (
    <View layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {m(
          msg(
            "The prompt can use {body}, {headers}, {query}, {wholeBody} and {request}. The filled-in prompt is all the agent sees.",
            {
              body: "{{body.a.b}}",
              headers: "{{headers.name}}",
              query: "{{query.name}}",
              wholeBody: "{{body}}",
              request: "{{request}}",
            },
          ),
        )}
      </Text>
      {task === null || resolved === null ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg("Save the task to get its webhook URL."))}
        </Text>
      ) : (
        <>
          <Pressable
            onPress={() => {
              if (resolved.copyable) copyText(resolved.address);
            }}
            layout={{ gap: 4 }}
          >
            <Text fontSize={17} color={theme.foreground}>
              {resolved.copyable ? m(msg("Webhook URL")) : m(msg("Webhook path"))}
            </Text>
            <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
              {resolved.address}
            </Text>
          </Pressable>
          {resolved.note !== null ? (
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {resolved.note}
            </Text>
          ) : null}
          <Button
            label={rotating ? m(msg("Rotating…")) : m(msg("Rotate URL"))}
            tone="danger"
            compact
            disabled={props.disabled || rotating}
            onPress={() => void rotate(task.id)}
          />
        </>
      )}
      {props.signatureConfigured ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg("Signature check configured on desktop/web."))}
        </Text>
      ) : null}
    </View>
  );
}

/** The grouped card's row separator, for rows nested inside one card row. */
function Hairline() {
  const theme = useTheme();
  return <View layout={{ height: 1, marginLeft: 18 }} style={{ background: theme.separator }} />;
}

function WebhookFilterRows(props: {
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  readonly disabled: boolean;
  readonly onChange: (
    update: (filters: ReadonlyArray<WebhookFilterDraft>) => ReadonlyArray<WebhookFilterDraft>,
  ) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const update = (id: WebhookFilterDraft["id"], patch: Partial<WebhookFilterDraft>) =>
    props.onChange((filters) =>
      filters.map((filter) => (filter.id === id ? { ...filter, ...patch } : filter)),
    );
  return (
    <View>
      {props.filters.map((filter, index) => (
        <View key={filter.id}>
          <Hairline />
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 12,
            }}
          >
            <Text fontSize={14} color={theme.secondary} layout={{ flex: 1 }}>
              {m(msg("Filter {number}", { number: index + 1 }))}
            </Text>
            <Pressable
              onPress={() => {
                if (!props.disabled)
                  props.onChange((filters) => removeWebhookFilterDraft(filters, filter.id));
              }}
            >
              <Icon name="trash" size={16} color={theme.danger} />
            </Pressable>
          </View>
          <FormField
            label={m(msg("Path", { $context: "webhook payload field path" }))}
            placeholder="body.action"
            defaultValue={filter.path}
            disabled={props.disabled}
            onChange={(path) => update(filter.id, { path })}
          />
          <ValueRow
            label={m(msg("Test", { $context: "noun, the comparison a webhook filter applies" }))}
            value={m(WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label ?? "")}
            chevron="down"
            disabled={props.disabled}
            menu={
              <MenuOverlay
                items={WEBHOOK_FILTER_OPS.map((option) => ({
                  id: option.op,
                  title: m(option.label),
                  group: "op",
                  on: option.op === filter.op,
                }))}
                onSelect={(id) => {
                  const known = WEBHOOK_FILTER_OPS.find((option) => option.op === id);
                  if (known) update(filter.id, { op: known.op });
                }}
              />
            }
          />
          {filter.op === "exists" ? null : (
            <FormField
              label={filter.op === "in" ? m(msg("Values, comma-separated")) : m(msg("Value"))}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- webhook action values
              placeholder={filter.op === "in" ? "opened, reopened" : "opened"}
              defaultValue={filter.value}
              disabled={props.disabled}
              onChange={(value) => update(filter.id, { value })}
            />
          )}
        </View>
      ))}
      {props.filters.length < MAX_WEBHOOK_FILTERS ? (
        <View>
          <Hairline />
          <ActionRow
            icon="plus"
            title={m(msg("Add filter"))}
            disabled={props.disabled}
            onPress={() =>
              props.onChange((filters) =>
                filters.length < MAX_WEBHOOK_FILTERS
                  ? [...filters, emptyWebhookFilterDraft()]
                  : filters,
              )
            }
          />
        </View>
      ) : null}
      {props.filters.length > 0 ? (
        <Caption>
          {m(
            msg(
              "Runs only when every filter matches. Other requests are logged as filtered. Separate “is one of” values with commas; a value can't contain a comma.",
            ),
          )}
        </Caption>
      ) : null}
    </View>
  );
}
