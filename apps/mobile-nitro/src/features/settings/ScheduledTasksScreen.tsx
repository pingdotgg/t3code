import {
  webhookSignatureIncomplete,
  webhookSignatureSummary,
  parseIntervalMinutes,
  scheduleDraftForTask,
  scheduleFromDraft,
  type ScheduleDraft,
} from "@t3tools/client-runtime/scheduled-task-schedule";
import { plainTypedText } from "@t3tools/client-runtime/typed-text";
import {
  scheduledTaskList,
  scheduledTaskListProblem,
  scheduledTaskScheduleLine,
} from "@t3tools/client-runtime/scheduled-task-list";
import { scheduledTaskLastRun } from "@t3tools/client-runtime/scheduled-task-runs";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  removeWebhookFilterDraft,
  WEBHOOK_FILTER_OPS,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
  cannotInheritWebhookSettings,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { nextLocalHour } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { weekdayShortLabel } from "@t3tools/client-runtime/weekday-label";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import {
  SCHEDULED_TASK_TEMPLATES,
  scheduledTaskGateScriptExample,
  type ScheduledTaskTemplate,
} from "@t3tools/client-runtime/scheduled-task-templates";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import {
  SCHEDULED_TASK_SEND_MODE_COPY,
  SCHEDULED_TASK_SEND_MODES,
} from "@t3tools/client-runtime/scheduled-task-send-mode";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  atomCommandFailureMessage,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_START_TIME,
  startTimeError,
  startTimeHint,
} from "@t3tools/client-runtime/scheduled-task-start-time";
import { webhookAddress, webhookHoldNote } from "@t3tools/client-runtime/webhook-address";
import { AuthOrchestrationOperateScope, AuthRelayReadScope } from "@t3tools/contracts/auth";
import { ProjectId, trimAsciiWhitespace, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  clampManagedRuntimeMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts/managedPolicy";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import {
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_WEBHOOK_FILTERS,
  type ScheduledTask,
  scheduledTaskThreadMode,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import {
  resolveProjectProviderInstanceEnabled,
  resolveReportedProviderEnabled,
} from "@t3tools/contracts/settings";
import { resolvePastedPath } from "@t3tools/shared/path";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useLocale, useMessages } from "../../i18n/messages.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentSession,
  useEnvironmentsWithScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { cloudLinkStateAtom } from "../../state/cloudLink.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, copyText, pickDate, showAlert } from "../../ui/uikit.ts";
import { openModelPickerForDraft, RUNTIME_MODE_CHOICES } from "../modelPicker/ModelPicker.tsx";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import {
  ActionRow,
  Note,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  StatusRow,
  TextBlock,
  ValueRow,
} from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import {
  type SettingsTarget,
  settingsTargetsAtom,
  selectOnlySettingsEnvironment,
  SettingsFilterBar,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";
import {
  changeDraftProject,
  createDraft,
  editDraft,
  hasScheduledTaskDraftChanges,
  readScheduledTaskEditorSession,
  rebaseScheduledTaskEditorSession,
  resolveWorktreeBranchLabel,
  scheduledTaskEditorAtom,
  setScheduledTaskEditorSession,
  unbindDraftFromThread,
  updateScheduledTaskEditorDraft,
  withImplicitFastModeSelection,
  type ScheduledTaskDraft,
  type ScheduledTaskEditorSession,
} from "./scheduledTaskDraft.ts";
import {
  DAYS,
  describeSchedule,
  formatNextScheduledTaskRun,
  formatRunAtDate,
  formatRunAtTime,
  toggleWeekday,
} from "./scheduledTaskForm.ts";
import { useLeaveGuard } from "./useGuardedDraft.ts";
import {
  useScheduledTaskBranches,
  useScheduledTaskDestinationLabel,
  useScheduledTaskThread,
} from "./ScheduledTaskPickers.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string> = {
  new_thread: msg("New thread each run"),
  continue: msg("Continue one thread"),
  fresh_session: msg("Fresh session in one thread"),
};

const tasksAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} });

/** apps/mobile's failure alert: interrupted commands stay quiet. */
function alertFailure(title: string, result: AtomCommandResult<unknown, unknown>): void {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    void showAlert(title, atomCommandFailureMessage(result, mNow));
  }
}

export function ScheduledTasksScreen() {
  const m = useMessages();
  const { availableTargets, selectedTargets, projectGroups, selectedProjectKey } =
    useSettingsScopeFilter();
  const projects =
    selectedProjectKey === null
      ? null
      : (projectGroups
          .find((group) => group.key === selectedProjectKey)
          ?.members.map((member) => member.project) ?? []);
  const targets = selectedTargets.filter(
    (target) =>
      projects === null ||
      projects.some((project) => project.environmentId === target.environmentId),
  );
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <View layout={{ flex: 1 }}>
      <SettingsFilterBar title={m(msg("Scheduled tasks"))} />
      <SettingsPage lazy>
        {targets.length === 0 ? (
          <Note>
            {availableTargets.length === 0
              ? m(msg("Connect an environment to view and create scheduled tasks."))
              : m(msg("No environments match these filters. Change the filter above."))}
          </Note>
        ) : (
          <TaskList environments={targets} now={now} projects={projects} />
        )}
      </SettingsPage>
    </View>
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
  if (!task.enabled) return resolve(msg`${{ schedule }} · Paused`);
  return task.nextRunAt
    ? resolve(
        msg`${{ schedule }} · ${{ nextRun: formatNextScheduledTaskRun(task.nextRunAt, now, resolve) }}`,
      )
    : schedule;
}

/** Every task of the environments in the filter, each once. */
function TaskList(props: {
  readonly environments: ReadonlyArray<SettingsTarget>;
  readonly now: number;
  /** The selected project's checkouts; null lists every task. */
  readonly projects: Parameters<typeof scheduledTaskList>[2];
}) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { environments, projects } = props;
  const live = useAtomValue(
    serverEnvironment.scheduledTasksLiveAcross(
      JSON.stringify(environments.map((environment) => environment.environmentId)),
    ),
  );
  const { rows, failures, loading, empty } = scheduledTaskList(environments, live, projects);
  // The form's environment picker moves a new task elsewhere.
  const permitted = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const target = environments.find((entry) => permitted.has(entry.environmentId));
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection separated>
        {failures.map(({ environment, failure }) => (
          <StatusRow
            key={`failed:${environment.environmentId}`}
            title={environment.label}
            line={m(msg("Could not load tasks"))}
            onPress={() => alert(environment.label, scheduledTaskListProblem(failure, m))}
          />
        ))}
        {rows.map(({ environment, task, timeZone }) => (
          <TaskRow
            key={`${environment.environmentId}:${task.id}`}
            environmentId={environment.environmentId}
            environmentLabel={environments.length > 1 ? environment.label : null}
            task={task}
            timeZone={timeZone}
            now={props.now}
          />
        ))}
        {loading ? (
          <TextBlock key="loading" lines={[m(msg("Loading tasks…"))]} />
        ) : rows.length === 0 && failures.length === 0 ? (
          <TextBlock
            key="empty"
            lines={[
              projects === null
                ? m(msg("No scheduled tasks yet."))
                : m(msg("No tasks in this project.")),
            ]}
          />
        ) : null}
        {target === undefined ? null : (
          <ActionRow
            key="new"
            icon="plus"
            title={m(msg("New scheduled task"))}
            onPress={() =>
              navigation.push("ScheduledTask", {
                environmentId: target.environmentId,
                taskId: null,
              })
            }
          />
        )}
      </GroupedSection>
      {empty && target !== undefined ? (
        <GroupedSection separated title={m(msg("Start from an example"))}>
          {SCHEDULED_TASK_TEMPLATES.map((template) => (
            <StatusRow
              key={template.id}
              title={m(template.title)}
              line={m(template.badge)}
              onPress={() =>
                navigation.push("ScheduledTask", {
                  environmentId: target.environmentId,
                  taskId: null,
                  templateId: template.id,
                })
              }
            />
          ))}
        </GroupedSection>
      ) : null}
    </View>
  );
}

function TaskRow(props: {
  readonly environmentId: EnvironmentId;
  /** Null while the list shows one environment, which leaves the line to the next run. */
  readonly environmentLabel: string | null;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
  readonly now: number;
}) {
  const { environmentId, task } = props;
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const lastRun = scheduledTaskLastRun(task);

  const act = async (action: "run" | "toggle" | "delete") => {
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
  const edit = () => navigation.push("ScheduledTask", { environmentId, taskId: task.id });

  return (
    <View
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
      <Pressable onPress={edit} layout={{ flex: 1, gap: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            fontSize={17}
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1 }}
          >
            {task.title}
          </Text>
          {lastRun === null ? null : (
            <Text fontSize={14} color={lastRun.failed ? theme.danger : theme.secondary}>
              {m(lastRun.label)}
            </Text>
          )}
        </View>
        {props.environmentLabel !== null ? (
          <View layout={{ flexDirection: "row", gap: 4 }}>
            <Text
              fontSize={14}
              color={theme.secondary}
              numberOfLines={1}
              ellipsizeMode="tail"
              layout={{ flexShrink: 1, minWidth: 0 }}
            >
              {props.environmentLabel}
            </Text>
            <Text
              fontSize={14}
              color={theme.secondary}
              numberOfLines={1}
              ellipsizeMode="tail"
              layout={{ flexShrink: 0, maxWidth: "85%" }}
            >
              {`· ${scheduledTaskScheduleLine(task, describeSchedule(task, props.timeZone, m, locale), m)}`}
            </Text>
          </View>
        ) : (
          <Text fontSize={14} color={theme.secondary} numberOfLines={1} ellipsizeMode="tail">
            {task.blockedByPolicy ?? taskSummary(task, props.timeZone, props.now, m, locale)}
          </Text>
        )}
      </Pressable>
      <EllipsisMenu
        accessibilityTitle={m(msg`Actions for ${{ title: task.title }}`)}
        items={[
          ...(lastRun?.error ? [{ id: "error", title: m(msg("Show last error")) }] : []),
          ...(task.blockedByPolicy ? [{ id: "blocked", title: m(msg("Why it can't run")) }] : []),
          { id: "edit", title: m(msg("Edit")) },
          ...(task.threadId !== null && scheduledTaskThreadMode(task) !== "new_thread"
            ? [{ id: "thread", title: m(msg("Open thread")) }]
            : []),
          {
            id: "toggle",
            title: task.enabled ? m(msg("Pause")) : m(msg("Resume")),
            disabled: !canOperate,
          },
          ...(task.schedule.type === "webhook"
            ? [{ id: "deliveries", title: m(msg("Deliveries")) }]
            : [{ id: "run", title: m(msg("Run now")), disabled: !canOperate }]),
          { id: "delete", title: m(msg("Delete")), destructive: true, disabled: !canOperate },
        ]}
        onSelect={(id) => {
          if (id === "error") alert(m(msg("Last run failed")), lastRun?.error ?? "");
          else if (id === "blocked") alert(task.title, task.blockedByPolicy ?? "");
          else if (id === "deliveries") {
            navigation.push("ScheduledTaskDeliveries", { environmentId, taskId: task.id });
          } else if (id === "thread" && task.threadId !== null) {
            openAppLink({
              kind: "thread",
              environmentId,
              threadId: task.threadId,
            });
          } else if (id === "edit") edit();
          else if (id === "delete") {
            void showAlert(m(msg("Delete task?")), task.title, [
              { title: m(msg("Cancel")), style: "cancel" },
              { title: m(msg("Delete")), style: "destructive" },
            ]).then((choice) => {
              if (choice === 1) void act("delete");
            });
          } else if (id === "toggle" || id === "run") void act(id);
        }}
      />
    </View>
  );
}

export function ScheduledTaskScreen() {
  const m = useMessages();
  const { environmentId, taskId, templateId } = useRoute()
    .params as SettingsRoutes["ScheduledTask"];
  const result = useAtomValue(tasksAtom(environmentId));
  const data = AsyncResult.getOrElse(result, () => null);
  if (data === null) {
    return (
      <SettingsPage lazy>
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
      <SettingsPage lazy>
        <Note tone="danger">{m(msg("This task no longer exists."))}</Note>
      </SettingsPage>
    );
  }
  // Keyed by id, not updatedAt: a rotated URL or a toggle elsewhere must not wipe the draft.
  return (
    <ScheduledTaskEditor
      key={`${environmentId}:${task?.id ?? templateId ?? "new"}`}
      initialEnvironmentId={environmentId}
      task={task}
      template={
        task === null
          ? SCHEDULED_TASK_TEMPLATES.find((template) => template.id === templateId)
          : undefined
      }
    />
  );
}

/** apps/mobile's FormField: a caption over an input inside a grouped card. */
function FormField(props: {
  readonly label: string;
  readonly defaultValue: string;
  readonly resolveEdit?: (previous: string, proposed: string) => string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly multiline?: boolean;
  /** For header names, templates and paths: the keyboard leaves the text as typed. */
  readonly verbatim?: boolean;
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
        verbatim={props.verbatim}
        onBeforeTextChange={({ text, proposedText }) => {
          if (props.disabled === true) return text;
          if (props.resolveEdit !== undefined) return props.resolveEdit(text, proposedText);
          return props.verbatim === true ? plainTypedText(text, proposedText) : proposedText;
        }}
        layout={props.multiline === true ? { minHeight: 96 } : { minHeight: 32 }}
      />
    </View>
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

function defaultProjectForEnvironment(
  allProjects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
) {
  const envProjects = allProjects.filter(
    (project) => project.environmentId === environmentId && project.archivedAt == null,
  );
  return envProjects.find((project) => project.pinnedAt != null) ?? envProjects[0] ?? null;
}

/** A new task's draft, prefilled from an example when one was picked. */
function newTaskDraft(
  project: EnvironmentProject | null,
  config: Parameters<typeof scheduledTaskDefaultModel>[0],
  template: ScheduledTaskTemplate | undefined,
  resolve: MessageResolver,
): ScheduledTaskDraft {
  const draft = createDraft(project?.id ?? null, scheduledTaskDefaultModel(config, project));
  return template === undefined
    ? draft
    : {
        ...draft,
        title: resolve(template.title),
        // English on purpose: the prompt is sent to the agent.
        prompt: template.description,
        schedule: scheduleDraftForTask(template),
      };
}

/** Drafts of editors that closed unsaved, until their task is opened again. */
const heldSessions = new Map<string, ScheduledTaskEditorSession>();

function ScheduledTaskEditor(props: {
  readonly initialEnvironmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly template?: ScheduledTaskTemplate | undefined;
}) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const targets = useAtomValue(settingsTargetsAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const sessionKey = `${props.initialEnvironmentId}:${props.task?.id ?? props.template?.id ?? "new"}`;

  // Initialize the shared editor session once per task so sub-pickers (branch, thread, model)
  // read and update the same draft across navigation pushes. A live update of the task is merged
  // into the open draft instead of replacing it.
  const session = useAtomValue(scheduledTaskEditorAtom);
  // Inputs take their text as they mount, before the effect below has started the session.
  const [held] = useState(() => heldSessions.get(sessionKey));
  useEffect(() => {
    const existing = readScheduledTaskEditorSession();
    if (existing !== null && existing.key === sessionKey) {
      if (props.task !== null && existing.draft.task !== props.task) {
        setScheduledTaskEditorSession(rebaseScheduledTaskEditorSession(existing, props.task));
      }
      return;
    }
    if (held !== undefined) {
      heldSessions.delete(sessionKey);
      setScheduledTaskEditorSession(
        props.task === null ? held : rebaseScheduledTaskEditorSession(held, props.task),
      );
      return;
    }
    const config = appAtomRegistry.get(
      serverEnvironment.configValueAtom(props.initialEnvironmentId),
    );
    const initialDraft =
      props.task !== null
        ? editDraft(props.task)
        : newTaskDraft(
            defaultProjectForEnvironment(
              appAtomRegistry.get(environmentProjects.projectsAtom),
              props.initialEnvironmentId,
            ),
            config,
            props.template,
            mNow,
          );
    setScheduledTaskEditorSession({
      key: sessionKey,
      environmentId: props.initialEnvironmentId,
      draft: initialDraft,
      base: initialDraft,
    });
  }, [held, props.initialEnvironmentId, props.task, props.template, sessionKey]);
  useEffect(
    () => () => {
      if (readScheduledTaskEditorSession()?.key === sessionKey) {
        setScheduledTaskEditorSession(null);
      }
    },
    [sessionKey],
  );

  const activeSession =
    session !== null && session.key === sessionKey
      ? session
      : held?.key === sessionKey
        ? held
        : null;
  const environmentId = activeSession?.environmentId ?? props.initialEnvironmentId;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const fallbackProject = defaultProjectForEnvironment(allProjects, environmentId);
  const draft: ScheduledTaskDraft =
    activeSession?.draft ??
    (props.task !== null
      ? editDraft(props.task)
      : newTaskDraft(fallbackProject, config, props.template, m));

  // Inputs are uncontrolled: one remounts when its untouched field takes a value saved elsewhere.
  const base = activeSession?.base ?? draft;
  const task = props.task;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const environmentUnavailable = !targets.some((target) => target.environmentId === environmentId);
  const canMoveDraft = targets.length > (environmentUnavailable ? 0 : 1);
  const environmentLabel =
    targets.find((target) => target.environmentId === environmentId)?.label ?? environmentId;

  // Pinned first. The chosen project stays listed after it is archived.
  const projects = allProjects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        (project.archivedAt == null ||
          project.id === draft.projectId ||
          project.id === draft.task?.projectId),
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));

  const selectedProject = projects.find((project) => project.id === draft.projectId) ?? null;

  const automaticBaseRef = draft.workspace === "worktree" && !trimAsciiWhitespace(draft.baseRef);
  const automaticBaseRefCwd = automaticBaseRef ? (selectedProject?.workspaceRoot ?? null) : null;
  const automaticBaseRefs = useScheduledTaskBranches(environmentId, automaticBaseRefCwd, "");
  const worktreeBaseRef = scheduledTaskWorktreeBaseRef(draft.baseRef, automaticBaseRefs.branches);
  // Until the project's refs load, the automatic base would save as `main`. A failed lookup is retried.
  const automaticBaseRefLoading = automaticBaseRefCwd !== null && !automaticBaseRefs.loaded;

  const deliveryLabel = m(msg({ context: "how a scheduled task sends its prompt" })`Delivery`);
  const deliveryMode = m(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].label);
  const destinationLabel = useScheduledTaskDestinationLabel(environmentId, draft.threadId);
  const boundThread = useScheduledTaskThread(environmentId, draft.threadId);
  // Bound runs use the thread's current model, so the locked row shows that one.
  const shownSelection =
    draft.threadId === null ? draft.modelSelection : (boundThread?.modelSelection ?? null);
  const modelOptions = buildModelOptions(config, shownSelection, draft.projectId);
  const modelLabel =
    findModelOption(config, modelOptions, shownSelection)?.label ??
    shownSelection?.model ??
    (modelOptions.length > 0 ? m(msg("Choose model")) : m(msg("No models available")));

  const allowedRuntimeModes = RUNTIME_MODE_CHOICES.filter(
    (choice) =>
      managedRuntimeModeDenial(config?.managedPolicy, choice.mode) === undefined ||
      choice.mode === draft.runtimeMode,
  );
  const effectiveRuntimeMode =
    clampManagedRuntimeMode(config?.managedPolicy, draft.runtimeMode) ?? draft.runtimeMode;
  const runtimeModeLabel =
    RUNTIME_MODE_CHOICES.find((choice) => choice.mode === effectiveRuntimeMode)?.label ??
    effectiveRuntimeMode;

  // Bumped when the form replaces text programmatically (e.g. webhook prompt or project switch).
  const [promptRevision, setPromptRevision] = useState(0);
  const [checkoutPathRevision, setCheckoutPathRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const submissionPending = useRef(false);
  const guard = useLeaveGuard({
    changed: !saving && hasScheduledTaskDraftChanges(base, draft),
    hold: () => {
      if (activeSession !== null) heldSessions.set(sessionKey, activeSession);
    },
    reopen: () => {
      // Editors share one session, so the draft waits while another task is open.
      if (readScheduledTaskEditorSession() !== null) return;
      navigation.push("ScheduledTask", {
        environmentId: props.initialEnvironmentId,
        taskId: task?.id ?? null,
        ...(props.template === undefined ? {} : { templateId: props.template.id }),
      });
    },
  });

  const disabled = !canOperate || saving || environmentUnavailable;
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true || task?.schedule.type === "once";
  const offersStartTime = config?.environment.capabilities.intervalStartTimes === true;
  const offersThreadModes = config?.environment.capabilities.scheduledTaskThreadModes === true;
  const offersGateScripts = config?.environment.capabilities.scheduledTaskGateScripts === true;

  const updateDraft = (update: (current: ScheduledTaskDraft) => ScheduledTaskDraft) =>
    updateScheduledTaskEditorDraft(update);
  const updateSchedule = (patch: Partial<ScheduleDraft>) =>
    updateDraft((current) => ({ ...current, schedule: { ...current.schedule, ...patch } }));

  const switchEnvironment = (nextEnvironmentId: EnvironmentId) => {
    if (task !== null || nextEnvironmentId === environmentId) return;
    const nextConfig = appAtomRegistry.get(serverEnvironment.configValueAtom(nextEnvironmentId));
    const nextProject = defaultProjectForEnvironment(allProjects, nextEnvironmentId);
    const nextModel = scheduledTaskDefaultModel(nextConfig, nextProject);
    const moved = {
      projectId: nextProject?.id ?? null,
      threadId: null,
      modelSelection: nextModel,
      modelSelectionIsExplicit: false,
      baseRef: "",
      checkoutPath: "",
    };
    setScheduledTaskEditorSession({
      key: sessionKey,
      environmentId: nextEnvironmentId,
      draft: { ...draft, ...moved },
      // What was typed stays a change, so leaving still asks about it.
      base: { ...base, ...moved },
    });
    setCheckoutPathRevision((revision) => revision + 1);
  };

  const save = async () => {
    const currentSession = readScheduledTaskEditorSession();
    const currentDraft = currentSession?.key === sessionKey ? currentSession.draft : draft;
    const currentEnvId =
      currentSession?.key === sessionKey ? currentSession.environmentId : environmentId;
    // A thread bound elsewhere during the edit is not the user's to drop.
    const savedThreadId =
      currentSession?.key === sessionKey ? currentSession.base.threadId : (task?.threadId ?? null);
    if (
      !canOperate ||
      submissionPending.current ||
      saving ||
      environmentUnavailable ||
      automaticBaseRefLoading
    )
      return;
    const sendWebhookSettings = cannotInheritWebhookSettings(
      (currentSession?.key === sessionKey ? currentSession.base : currentDraft).schedule.mode,
      task?.schedule.type,
    );
    const planned = scheduleFromDraft(
      offersStartTime
        ? currentDraft.schedule
        : // The hidden field can still hold a time picked for another environment.
          { ...currentDraft.schedule, ...EMPTY_START_TIME },
      sendWebhookSettings,
      task?.schedule.type === "webhook" ? task.schedule.signature : undefined,
    );
    if (
      currentDraft.schedule.mode === "webhook" &&
      parseMaxDeliveryAge(currentDraft.schedule.maxDeliveryAgeMinutes) === undefined
    ) {
      void showAlert(
        m(msg("Invalid age limit")),
        m(
          msg`Enter whole minutes from 1 to ${{ max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }}, or leave it blank.`,
        ),
      );
      return;
    }
    if (webhookSignatureIncomplete(currentDraft.schedule, task?.webhook?.hasSecret === true)) {
      void showAlert(
        m(msg("Signing secret is required")),
        m(msg("Enter the signature header and secret.")),
      );
      return;
    }
    if (currentDraft.schedule.mode === "once" && !offersOnce) {
      void showAlert(
        m(msg("Once is not available here")),
        m(
          msg`This environment runs an older ${{ product: "T3 Code" }}. Update it to schedule a one-time task, or pick another schedule.`,
        ),
      );
      return;
    }
    if (
      currentDraft.schedule.mode === "webhook" &&
      (sendWebhookSettings ||
        webhookFilterDraftsChanged(
          currentDraft.schedule.savedFilters,
          currentDraft.schedule.filters,
        ))
    ) {
      const parsedFilters = parseWebhookFilterDrafts(currentDraft.schedule.filters, m);
      if ("error" in parsedFilters) {
        void showAlert(m(msg("Invalid filter")), parsedFilters.error);
        return;
      }
    }
    if (currentDraft.schedule.mode === "webhook" && planned === null) {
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
    if (
      !currentDraft.title.trim() ||
      !currentDraft.prompt.trim() ||
      currentDraft.projectId === null ||
      !currentDraft.modelSelection ||
      !planned ||
      (currentDraft.workspace === "existing_worktree" && !currentDraft.checkoutPath.trim())
    ) {
      void showAlert(
        m(msg("Incomplete task")),
        m(msg("Add a name, prompt, project, model, valid schedule, and checkout path if needed.")),
      );
      return;
    }
    if (!projects.some((project) => project.id === currentDraft.projectId)) {
      void showAlert(
        m(msg("Project unavailable")),
        m(msg("Choose a project in this environment.")),
      );
      return;
    }
    const input: ScheduledTaskUpsertInput = {
      ...(task === null ? {} : { id: task.id, requireExisting: true }),
      title: currentDraft.title.trim(),
      prompt: currentDraft.prompt.trim(),
      enabled: currentDraft.enabled,
      schedule: planned,
      projectId: ProjectId.make(currentDraft.projectId),
      modelSelection: withImplicitFastModeSelection(
        currentDraft.modelSelection,
        config?.providers ?? [],
      ),
      threadId: currentDraft.threadId,
      ...(currentDraft.threadId === null && savedThreadId !== null ? { unbindThread: true } : {}),
      ...(offersThreadModes ? { threadMode: currentDraft.threadMode } : {}),
      // Only an edited mode is sent, so a stale form keeps a mode changed elsewhere.
      ...(currentDraft.sendMode === (task?.sendMode ?? "queue")
        ? {}
        : { sendMode: currentDraft.sendMode }),
      workspaceStrategy:
        currentDraft.workspace === "root"
          ? { type: "root" }
          : currentDraft.workspace === "existing_worktree"
            ? { type: "existing_worktree", worktreePath: currentDraft.checkoutPath.trim() }
            : {
                type: "worktree",
                baseRef: worktreeBaseRef,
                startFromOrigin: currentDraft.startFromOrigin,
              },
      runtimeMode:
        clampManagedRuntimeMode(config?.managedPolicy, currentDraft.runtimeMode) ??
        currentDraft.runtimeMode,
      interactionMode: task?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
      ...(offersGateScripts ? { gateScript: currentDraft.gateScript.trim() || null } : {}),
      creationSource: task?.creationSource ?? "mobile",
    };
    submissionPending.current = true;
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.upsertScheduledTask,
      { environmentId: currentEnvId, input },
      { reportFailure: false },
    );
    setSaving(false);
    submissionPending.current = false;
    if (result._tag === "Failure") {
      guard.restore();
      alertFailure(m(msg("Could not save task")), result);
      return;
    }
    if (navigation.isFocused()) guard.leave();
    // A covered editor now edits the task it created, so saving again does not create another.
    else if (task === null)
      navigation.setParams({ environmentId: currentEnvId, taskId: result.value.task.id });
  };

  const scheduleOptions = [
    { value: "fixed_time" as const, label: m(msg("At a time")) },
    // Older servers reject one-time schedules on save.
    ...(offersOnce || draft.schedule.mode === "once"
      ? [
          {
            value: "once" as const,
            label: m(msg({ context: "one-time schedule option" })`Once`),
          },
        ]
      : []),
    { value: "interval" as const, label: m(msg("Interval")) },
    ...(webhookDenial === undefined || draft.schedule.mode === "webhook"
      ? [{ value: "webhook" as const, label: m(msg("On webhook")) }]
      : []),
  ];
  const runAt = new Date(draft.schedule.runAt);
  const intervalValid = parseIntervalMinutes(draft.schedule.intervalMinutes) >= 1;
  const startTimeProblem = startTimeError(
    draft.schedule.startTime,
    parseIntervalMinutes(draft.schedule.intervalMinutes) * 60_000,
  );
  const destinationFooter =
    draft.threadMode === "new_thread"
      ? m(msg("Each run starts a new thread."))
      : draft.threadMode === "continue"
        ? draft.threadId === null
          ? m(
              msg(
                "Runs continue one conversation. The first run starts the thread. Deleting it also deletes this task.",
              ),
            )
          : m(msg("Runs continue one conversation. Deleting it also deletes this task."))
        : draft.threadId === null
          ? m(
              msg(
                "Runs share one thread, each in a fresh session without earlier runs' context. The first run starts the thread. Deleting it also deletes this task.",
              ),
            )
          : m(
              msg(
                "Runs share one thread, each in a fresh session without earlier runs' context. Deleting it also deletes this task.",
              ),
            );

  const symbolOf = useEnvironmentSymbol();
  return (
    <SettingsPage lazy>
      {canOperate ? null : (
        <Note>{m(msg("This connection can view scheduled tasks but can't change them."))}</Note>
      )}
      {environmentUnavailable ? (
        <Note tone="danger">
          {m(msg("This environment is disconnected. Reconnect before saving."))}
        </Note>
      ) : null}
      {canMoveDraft || task !== null ? (
        <GroupedSection>
          <ValueRow
            label={m(msg("Runs on"))}
            value={environmentLabel}
            chevron="menu"
            disabled={task !== null || saving || !canMoveDraft}
            menu={
              task !== null || !canMoveDraft ? undefined : (
                <MenuOverlay
                  items={targets.map((target) => ({
                    id: target.environmentId,
                    title: target.label,
                    systemImage: symbolOf(target.environmentId),
                    group: "env",
                    on: target.environmentId === environmentId,
                  }))}
                  onSelect={(id) => {
                    const target = targets.find((entry) => entry.environmentId === id);
                    if (target) switchEnvironment(target.environmentId);
                  }}
                />
              )
            }
          />
        </GroupedSection>
      ) : null}
      <GroupedSection
        separated
        title={m(msg({ context: "section heading for a scheduled task" })`Task`)}
      >
        <FormField
          key={`title:${base.title}`}
          label={m(msg("Name"))}
          placeholder={m(msg("Check for issues"))}
          defaultValue={draft.title}
          disabled={disabled}
          onChange={(title) => updateDraft((current) => ({ ...current, title }))}
        />
        <FormField
          key={`prompt:${promptRevision}:${base.prompt}`}
          label={m(msg("Prompt"))}
          placeholder={m(msg("What should the agent do each time?"))}
          defaultValue={draft.prompt}
          disabled={disabled}
          multiline
          onChange={(prompt) => updateDraft((current) => ({ ...current, prompt }))}
        />
      </GroupedSection>
      <GroupedSection
        separated
        title={m(msg({ context: "section heading: project and model" })`Context`)}
      >
        <ValueRow
          label={m(msg("Project"))}
          value={
            selectedProject?.title ??
            (projects.length > 0 ? m(msg("Choose project")) : m(msg("No projects available")))
          }
          chevron="menu"
          disabled={disabled || projects.length === 0}
          menu={
            projects.length === 0 ? undefined : (
              <MenuOverlay
                items={projects.map((project) => ({
                  id: project.id,
                  title: project.title,
                  group: "project",
                  on: project.id === draft.projectId,
                }))}
                onSelect={(id) => {
                  const project = projects.find((item) => item.id === id);
                  if (!project) return;
                  updateDraft((current) => {
                    const selectedProvider = config?.providers.find(
                      (provider) => provider.instanceId === current.modelSelection?.instanceId,
                    );
                    const keepsExplicitModel =
                      current.modelSelectionIsExplicit &&
                      (current.modelSelection === null ||
                        !config?.settings ||
                        (selectedProvider
                          ? resolveReportedProviderEnabled(
                              config.settings,
                              project.id,
                              selectedProvider,
                            )
                          : resolveProjectProviderInstanceEnabled(
                              config.settings,
                              project.id,
                              current.modelSelection.instanceId,
                            )));
                    return {
                      ...changeDraftProject(current, project.id),
                      modelSelection: keepsExplicitModel
                        ? current.modelSelection
                        : scheduledTaskDefaultModel(config, project),
                      modelSelectionIsExplicit: keepsExplicitModel,
                    };
                  });
                  setCheckoutPathRevision((revision) => revision + 1);
                }}
              />
            )
          }
        />
        <ValueRow
          label={m(msg("Model"))}
          value={modelLabel}
          chevron="right"
          // The saved selection only seeds new threads; bound runs use the thread's own model.
          disabled={disabled || draft.threadId !== null}
          onPress={() =>
            openModelPickerForDraft({
              environmentId,
              projectId: draft.projectId,
              selection: draft.modelSelection,
              runtimeMode: effectiveRuntimeMode,
              onSelectModel: (modelSelection) =>
                updateDraft((current) => ({
                  ...current,
                  modelSelection,
                  modelSelectionIsExplicit: true,
                })),
              onUpdateRuntimeMode: (runtimeMode) =>
                updateDraft((current) => ({ ...current, runtimeMode })),
            })
          }
        />
        <ValueRow
          label={m(msg("Permissions"))}
          value={m(runtimeModeLabel)}
          chevron="menu"
          disabled={disabled || allowedRuntimeModes.length <= 1}
          menu={
            <MenuOverlay
              items={allowedRuntimeModes.map((choice) => ({
                id: choice.mode,
                title: m(choice.label),
                group: "runtime",
                on: choice.mode === effectiveRuntimeMode,
              }))}
              onSelect={(id) => {
                const match = allowedRuntimeModes.find((choice) => choice.mode === id);
                if (match) updateDraft((current) => ({ ...current, runtimeMode: match.mode }));
              }}
            />
          }
        />
      </GroupedSection>
      {offersThreadModes || draft.threadMode !== "new_thread" ? (
        <GroupedSection separated title={m(msg("Destination"))} footer={destinationFooter}>
          {offersThreadModes ? (
            <ValueRow
              key="thread-mode"
              label={m(msg("Runs go to"))}
              value={m(THREAD_MODE_LABELS[draft.threadMode])}
              chevron="menu"
              disabled={disabled}
              menu={
                <MenuOverlay
                  items={(Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map(
                    (mode) => ({
                      id: mode,
                      title: m(THREAD_MODE_LABELS[mode]),
                      group: "thread-mode",
                      on: draft.threadMode === mode,
                    }),
                  )}
                  onSelect={(id) => {
                    if (id === "new_thread") {
                      updateDraft((current) => ({
                        ...unbindDraftFromThread(current),
                        threadMode: id,
                      }));
                    } else if (id === "continue" || id === "fresh_session") {
                      updateDraft((current) => ({ ...current, threadMode: id }));
                    }
                  }}
                />
              }
            />
          ) : null}
          {draft.threadMode === "continue" &&
          config?.environment.capabilities.scheduledTaskSendMode === true ? (
            <ValueRow
              key="send-mode"
              label={deliveryLabel}
              value={deliveryMode}
              chevron="menu"
              disabled={disabled}
              menu={
                <MenuOverlay
                  accessibilityTitle={`${deliveryLabel}, ${deliveryMode}`}
                  items={SCHEDULED_TASK_SEND_MODES.map((mode) => ({
                    id: mode,
                    title: m(SCHEDULED_TASK_SEND_MODE_COPY[mode].label),
                    group: "send-mode",
                    on: draft.sendMode === mode,
                  }))}
                  onSelect={(id) => {
                    const mode = SCHEDULED_TASK_SEND_MODES.find((candidate) => candidate === id);
                    if (mode) updateDraft((current) => ({ ...current, sendMode: mode }));
                  }}
                />
              }
            />
          ) : null}
          {draft.threadMode !== "new_thread" ? (
            <ValueRow
              key="thread"
              label={m(msg("Thread"))}
              value={destinationLabel}
              chevron="right"
              // Without thread modes there is no way back to a new thread each run, so stay read-only.
              disabled={disabled || !offersThreadModes || draft.projectId === null}
              onPress={() => navigation.push("ScheduledTaskThread")}
            />
          ) : null}
        </GroupedSection>
      ) : null}
      <GroupedSection separated title={m(msg("Workspace"))}>
        <ValueRow
          label={m(msg("Run in"))}
          value={
            draft.workspace === "worktree"
              ? m(msg("New worktree"))
              : draft.workspace === "root"
                ? m(msg("Project checkout"))
                : m(msg("Specific checkout"))
          }
          chevron="menu"
          disabled={disabled}
          menu={
            <MenuOverlay
              items={[
                {
                  id: "worktree",
                  title: m(msg("New worktree")),
                  group: "workspace",
                  on: draft.workspace === "worktree",
                },
                {
                  id: "root",
                  title: m(msg("Project checkout")),
                  group: "workspace",
                  on: draft.workspace === "root",
                },
                {
                  id: "existing_worktree",
                  title: m(msg("Specific checkout")),
                  group: "workspace",
                  on: draft.workspace === "existing_worktree",
                },
              ]}
              onSelect={(id) => {
                if (id === "worktree" || id === "root" || id === "existing_worktree") {
                  updateDraft((current) => ({ ...current, workspace: id }));
                }
              }}
            />
          }
        />
        {draft.workspace === "worktree" ? (
          <ValueRow
            key="base-branch"
            label={m(msg("Base branch"))}
            value={resolveWorktreeBranchLabel(
              {
                branchName: automaticBaseRefLoading ? null : worktreeBaseRef,
                startFromOrigin: draft.startFromOrigin,
              },
              m,
            )}
            chevron="right"
            disabled={disabled || draft.projectId === null}
            onPress={() => navigation.push("ScheduledTaskBranch")}
          />
        ) : null}
        {draft.workspace === "existing_worktree" ? (
          <FormField
            key={`checkout:${checkoutPathRevision}:${base.checkoutPath}`}
            label={m(msg("Checkout path"))}
            placeholder="/path/to/worktree"
            defaultValue={draft.checkoutPath}
            disabled={disabled}
            resolveEdit={resolvePastedPath}
            onChange={(checkoutPath) => updateDraft((current) => ({ ...current, checkoutPath }))}
          />
        ) : null}
      </GroupedSection>
      <GroupedSection
        separated
        title={m(msg({ context: "noun, section heading" })`Schedule`)}
        {...(draft.schedule.mode === "fixed_time"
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
            selected={draft.schedule.mode}
            onSelect={(mode) => {
              if (disabled) return;
              if (mode === "webhook" && !draft.prompt.trim()) {
                updateDraft((current) => ({ ...current, prompt: DEFAULT_WEBHOOK_PROMPT }));
                setPromptRevision((revision) => revision + 1);
              }
              updateDraft((current) => ({
                ...current,
                schedule: {
                  ...current.schedule,
                  mode,
                  runAt:
                    mode === "once" && !current.schedule.runAt
                      ? nextLocalHour(Date.now()).toISOString()
                      : current.schedule.runAt,
                },
              }));
            }}
          />
        </View>
        {draft.schedule.mode === "fixed_time" ? (
          <>
            <FormField
              key={`time:${base.schedule.timeOfDay}`}
              label={m(msg({ context: "time of day" })`Time`)}
              placeholder="09:00"
              defaultValue={draft.schedule.timeOfDay}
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
                const on = draft.schedule.weekdays.includes(day);
                return (
                  <Pressable
                    key={day}
                    onPress={() => {
                      if (disabled) return;
                      updateDraft((current) => ({
                        ...current,
                        schedule: {
                          ...current.schedule,
                          weekdays: toggleWeekday(current.schedule.weekdays, day),
                        },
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
                      {weekdayShortLabel(day, locale)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </>
        ) : draft.schedule.mode === "once" ? (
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
        ) : draft.schedule.mode === "interval" ? (
          <>
            <FormField
              key={`interval:${base.schedule.intervalMinutes}`}
              label={m(msg("Minutes between runs"))}
              defaultValue={draft.schedule.intervalMinutes}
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
            {offersStartTime ? (
              <FormField
                key={`start-time:${base.schedule.startTime}`}
                label={m(msg("Start time"))}
                placeholder="09:00"
                defaultValue={draft.schedule.startTime}
                disabled={disabled}
                onChange={(startTime) => updateSchedule({ startTime: startTime.trim() })}
              />
            ) : null}
            {offersStartTime ? (
              <Caption
                key="start-time-hint"
                {...(startTimeProblem === null ? {} : { tone: "danger" as const })}
              >
                {m(startTimeProblem ?? startTimeHint(draft.schedule.startTime))}
              </Caption>
            ) : null}
          </>
        ) : webhookDenial !== undefined && draft.enabled ? (
          <Caption key="webhook-denied">
            {m(
              msg`${{ reason: webhookDenial }} Switch the task to a timer, or turn it off, to save it.`,
            )}
          </Caption>
        ) : (
          <>
            <WebhookScheduleDetails
              key="webhook"
              environmentId={environmentId}
              task={task}
              disabled={disabled}
            />
            <Hairline key="max-age-separator" />
            <FormField
              key={`max-age:${base.schedule.maxDeliveryAgeMinutes}`}
              label={m(msg("Skip requests older than (minutes)"))}
              placeholder={m(msg("Run every request"))}
              defaultValue={draft.schedule.maxDeliveryAgeMinutes}
              disabled={disabled}
              onChange={(maxDeliveryAgeMinutes) => updateSchedule({ maxDeliveryAgeMinutes })}
            />
            <WebhookFilterRows
              key="filters"
              filters={draft.schedule.filters}
              disabled={disabled}
              onChange={(update) =>
                updateDraft((current) => ({
                  ...current,
                  schedule: { ...current.schedule, filters: update(current.schedule.filters) },
                }))
              }
            />
            <Hairline key="replay-separator" />
            <View key="replay">
              <FormField
                key={base.schedule.replayKey}
                label={m(msg("Duplicate request key"))}
                placeholder="{{headers.delivery-id}}"
                verbatim
                defaultValue={draft.schedule.replayKey}
                disabled={disabled}
                onChange={(replayKey) => updateSchedule({ replayKey })}
              />
              <Caption>{m(msg("Requests with the same key run only once within 7 days."))}</Caption>
            </View>
            <Hairline key="coalesce-key-separator" />
            <FormField
              key={`coalesce-key:${base.schedule.coalesceKey}`}
              label={m(msg("Coalesce key template"))}
              placeholder="{{body.id}}"
              verbatim
              defaultValue={draft.schedule.coalesceKey}
              disabled={disabled}
              onChange={(coalesceKey) => updateSchedule({ coalesceKey })}
            />
            <Hairline key="coalesce-window-separator" />
            <View key="coalesce-window">
              <FormField
                key={base.schedule.coalesceWindowSeconds}
                label={m(msg("Coalesce window (seconds, 10–3600)"))}
                placeholder="120"
                defaultValue={draft.schedule.coalesceWindowSeconds}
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
            <Hairline key="signature-separator" />
            <ValueRow
              key="signature"
              label={m(msg("Signature"))}
              value={webhookSignatureSummary(draft.schedule, task?.webhook?.hasSecret === true, m)}
              chevron="right"
              disabled={disabled}
              onPress={() => navigation.push("ScheduledTaskSignature")}
            />
          </>
        )}
        {offersGateScripts && draft.schedule.mode !== "webhook" ? (
          <View key="gate">
            <FormField
              key={base.gateScript}
              label={m(msg("Gate script (optional)"))}
              placeholder={scheduledTaskGateScriptExample(config.environment.platform.os)}
              verbatim
              defaultValue={draft.gateScript}
              disabled={disabled}
              onChange={(gateScript) => updateDraft((current) => ({ ...current, gateScript }))}
            />
            <Caption>
              {m(msg("Runs before each scheduled run. The agent starts only if it exits 0."))}
            </Caption>
          </View>
        ) : null}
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
            {m(msg({ context: "switch label, whether the task runs" })`Enabled`)}
          </Text>
          <Switch
            value={draft.enabled}
            disabled={disabled}
            accessibilityTitle={m(msg({ context: "switch label, whether the task runs" })`Enabled`)}
            onChange={(enabled) => updateDraft((current) => ({ ...current, enabled }))}
          />
        </View>
      </GroupedSection>
      <GroupedSection>
        <ActionRow
          icon="checkmark.circle"
          title={task === null ? m(msg("Create task")) : m(msg("Save changes"))}
          busyTitle={m(msg("Saving…"))}
          busy={saving}
          disabled={
            disabled ||
            automaticBaseRefLoading ||
            // The server refuses an enabled webhook task under this policy.
            (draft.enabled && draft.schedule.mode === "webhook" && webhookDenial !== undefined)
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
  readonly disabled: boolean;
}) {
  const { environmentId, task } = props;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const [rotating, setRotating] = useState(false);
  const connection = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const webhook = task?.schedule.type === "webhook" ? task.webhook : undefined;
  const resolved = webhook ? webhookAddress(webhook, httpBaseUrl, m) : null;
  const publicUrl = webhook?.url != null;
  const canReadLink = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const linkState = useOptionalAtomValue(
    publicUrl && canReadLink ? cloudLinkStateAtom(environmentId) : null,
  );
  const link = linkState === null ? null : AsyncResult.getOrElse(linkState, () => null);
  const note = publicUrl
    ? m(webhookHoldNote(link === null ? undefined : (link.holdWebhooksWhileOffline ?? false)))
    : (resolved?.note ?? null);
  const rotate = async (id: ScheduledTask["id"]) => {
    const choice = await showAlert(
      m(msg("Rotate URL?")),
      m(msg("The current URL stops working immediately.")),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        {
          title: m(msg({ context: "verb, replace the webhook URL" })`Rotate`),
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
          msg`The prompt can use ${{ body: "{{body.a.b}}" }}, ${{ headers: "{{headers.name}}" }}, ${{ query: "{{query.name}}" }}, ${{ wholeBody: "{{body}}" }} and ${{ request: "{{request}}" }}. The filled-in prompt is all the agent sees.`,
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
          {note !== null ? (
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {note}
            </Text>
          ) : null}
          {publicUrl ? (
            <Button
              label={m(msg("Change in Sharing & access"))}
              tone="text"
              compact
              onPress={() => {
                selectOnlySettingsEnvironment(environmentId);
                navigation.push("Access");
              }}
            />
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
              {m(msg`Filter ${{ number: index + 1 }}`)}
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
            label={m(msg({ context: "webhook payload field path" })`Path`)}
            placeholder="body.action"
            verbatim
            defaultValue={filter.path}
            disabled={props.disabled}
            onChange={(path) => update(filter.id, { path })}
          />
          <Hairline />
          <ValueRow
            label={m(msg({ context: "noun, the comparison a webhook filter applies" })`Test`)}
            value={m(WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label ?? "")}
            chevron="menu"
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
          {filter.op === "exists" ? null : <Hairline />}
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
