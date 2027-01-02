import {
  SCHEDULED_TASK_TEMPLATES,
  scheduledTaskGateScriptExample,
  type ScheduledTaskTemplate,
} from "@t3tools/client-runtime/scheduled-task-templates";
import {
  POP_DIRECTIONAL_ISOLATE,
  markdownProseDirection,
  textDirection,
  textDirectionIsolate,
} from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import {
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_WEBHOOK_FILTERS,
  reportedScheduledRunStatus,
  ScheduledTaskSendMode,
  ScheduledTaskThreadMode,
  ScheduledTaskUpsertInput,
  scheduledTaskThreadMode,
  type ScheduledTask,
  ScheduledTaskWebhookDeliveryId,
} from "@t3tools/contracts/scheduledTask";
import {
  EnvironmentId,
  ScheduledTaskId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TimestampFormat } from "@t3tools/contracts/settings";
import {
  nextLocalHour,
  scheduledRunAtDraft,
  scheduleTimeZoneLabel,
} from "@t3tools/client-runtime/scheduled-task-time-zone";
import {
  SCHEDULED_TASK_SEND_MODE_COPY,
  SCHEDULED_TASK_SEND_MODES,
} from "@t3tools/client-runtime/scheduled-task-send-mode";
import { threadTitleMatchesQuery } from "@t3tools/client-runtime/state/thread-search";
import {
  AlarmClock,
  ArrowRight,
  CalendarClock,
  Ellipsis,
  FlaskConical,
  GitBranch,
  ChevronDown,
  Inbox,
  MessageSquare,
  Package,
  Pencil,
  Play,
  Trash2,
} from "lucide";

import { AppRoute, threadRoute } from "../../routes.ts";
import type { ShellState } from "../../model.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  Combobox,
  ConfirmDialog,
  Dialog,
  Input,
  Label,
  LucideIcon,
  type LucideIconNode,
  Menu,
  PageEmptyState,
  PageEmptyTile,
  PageEmptyTiles,
  SegmentedControl,
  Settings,
  Skeleton,
  Switch,
  Textarea,
  Toast,
  ToggleGroup,
} from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import {
  defaultWebhookPrompt,
  type DraftProblem,
  draftToUpsert,
  newFilterDraft,
  draftModelFor,
  newTaskDraft,
  RUN_STATUS_LABELS,
  RUN_STATUS_VARIANTS,
  ScheduleMode,
  scheduleLabel,
  TaskDraft,
  rebaseTaskDraft,
  taskToDraft,
  webhookDeliveryLabel,
  webhookDeliveryVariant,
  webhookFilterOpChoices,
  WebhookFilterOp,
  weekdayShortLabel,
  WorkspaceMode,
  workspaceDraft,
} from "./DataScheduledTasks.ts";
import { formatScheduledRelative } from "./DataFormat.ts";
import { DataBranchPicker, ListBranches } from "./DataBranchPicker.ts";
import { DataModelOptionValue, DataModelPicker } from "./DataModelPicker.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { ScheduledTaskEnvironmentSelect } from "./ScheduledTaskEnvironmentSelect.ts";
import { WebhookDeliveryMode } from "./WebhookDeliveryMode.ts";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { msg, plural } from "gt-i18n";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

const DraftTextField = Schema.Literals([
  "title",
  "prompt",
  "intervalMinutes",
  "timeOfDay",
  "runAt",
  "baseRef",
  "existingWorktreePath",
  "model",
  "signatureHeader",
  "signaturePrefix",
  "maxDeliveryAgeMinutes",
  "replayKey",
  "coalesceKey",
  "coalesceWindowSeconds",
  "gateScript",
]);
type DraftTextField = typeof DraftTextField.Type;

const TaskAction = Schema.Literals(["enable", "disable", "run", "delete", "rotate"]);
type TaskAction = typeof TaskAction.Type;

/** The signing secret, redacted so the message log, history and hydration never hold its text. */
const SigningSecret = Schema.Redacted(Schema.String);

const Deliveries = Schema.Struct({
  taskId: ScheduledTaskId,
  rows: Schema.NullOr(Schema.Array(SettingsDataApi.DataWebhookDelivery)),
  selectedId: Schema.NullOr(ScheduledTaskWebhookDeliveryId),
  selected: Schema.NullOr(SettingsDataApi.DataWebhookDeliveryDetail),
});

export const ScheduledTasksSettingsModel = Schema.Struct({
  tasks: Schema.NullOr(SettingsDataApi.DataScheduledTasks),
  error: Schema.NullOr(Schema.String),
  timestampFormat: TimestampFormat,
  draft: Schema.NullOr(TaskDraft),
  /** Per field, the task as the server last sent it while the draft still matched it. */
  draftBase: Schema.NullOr(TaskDraft),
  /** The fields both this form and another client changed: one put back to its base stays. */
  draftKept: Schema.Array(Schema.String),
  secret: Schema.NullOr(SigningSecret),
  draftError: Schema.NullOr(Schema.String),
  saving: Schema.Boolean,
  pending: Schema.Array(ScheduledTaskId),
  actionsMenuId: Schema.NullOr(ScheduledTaskId),
  deliveries: Schema.NullOr(Deliveries),
  models: Schema.Array(SettingsDataApi.DataModelOption),
  modelSource: Schema.NullOr(SettingsDataApi.DataScheduledTaskModelSource),
  /** apps/web's destination combobox: whether its list shows, and what it searches. */
  destinationOpen: Schema.Boolean,
  threadQuery: Schema.String,
  threadHits: Schema.Array(SettingsDataApi.DataThreadHit),
  deepLinkTaskId: Schema.NullOr(ScheduledTaskId),
  /** The editor came from a `?taskId=` link, whose opener is gone, so closing focuses its row. */
  linkedEditor: Schema.Boolean,
  /** The task whose delete is waiting on the confirm dialog. */
  confirming: ConfirmDialog.State(ScheduledTaskId),
});
export type ScheduledTasksSettingsModel = typeof ScheduledTasksSettingsModel.Type;

/** The "Runs on" value of the primary environment, whose projects carry no environment id. */

export const ScheduledTasksSettingsMessage = UiSchema.TaggedEnum({
  ReceivedTasks: { tasks: SettingsDataApi.DataScheduledTasks },
  FailedTasks: { message: Schema.String },
  ReceivedTimestampFormat: { timestampFormat: TimestampFormat },
  CompletedReadDeepLink: { taskId: Schema.NullOr(ScheduledTaskId) },
  PressedNewTask: {},
  PressedUseTemplate: { index: Schema.Number },
  PressedEditTask: { id: ScheduledTaskId },
  PressedCancelEditor: {},
  RequestedCloseEditor: {},
  UpdatedDraftField: { field: DraftTextField, value: Schema.String },
  UpdatedSigningSecret: { value: SigningSecret },
  SelectedDraftProject: { projectId: ProjectId },
  SelectedDraftEnvironment: { environmentId: EnvironmentId },
  SelectedScheduleMode: { mode: ScheduleMode },
  SelectedWorkspaceMode: { mode: WorkspaceMode },
  SelectedDraftModel: { instanceId: ProviderInstanceId, model: Schema.String },
  ChangedDraftModelOptions: { options: Schema.Array(DataModelOptionValue) },
  SelectedModelInstance: { instanceId: ProviderInstanceId },
  SelectedThreadMode: { mode: ScheduledTaskThreadMode },
  SelectedSendMode: { mode: ScheduledTaskSendMode },
  SelectedSignatureEncoding: { encoding: Schema.Literals(["hex", "base64"]) },
  PickedDaysToRun: { days: Schema.Array(Schema.Number) },
  ToggledDraftEnabled: {},
  ToggledStartFromOrigin: {},
  ToggledSignature: {},
  PressedAddFilter: {},
  PressedRemoveFilter: { id: Schema.String },
  UpdatedFilterPath: { id: Schema.String, value: Schema.String },
  SelectedFilterOp: { id: Schema.String, op: WebhookFilterOp },
  UpdatedFilterValue: { id: Schema.String, value: Schema.String },
  UpdatedThreadQuery: { value: Schema.String },
  SucceededSearchThreads: {
    query: Schema.String,
    hits: Schema.Array(SettingsDataApi.DataThreadHit),
  },
  FailedSearchThreads: { message: Schema.String },
  PickedDestinationThread: { id: ThreadId, title: Schema.String },
  OpenedDestination: {},
  ClosedDestination: {},
  PressedSaveTask: {},
  SucceededSaveScheduledTask: {},
  FailedSaveScheduledTask: { message: Schema.String },
  PressedTaskAction: { id: ScheduledTaskId, action: TaskAction },
  RequestedOpenTaskActions: { id: ScheduledTaskId },
  RequestedCloseTaskActions: {},
  PickedTaskActionsItem: { id: ScheduledTaskId, item: Schema.String },
  PressedConfirmDeleteTask: {},
  CancelledDeleteTask: {},
  SucceededRunTaskAction: { id: ScheduledTaskId, action: TaskAction },
  FailedRunTaskAction: { id: ScheduledTaskId, message: Schema.String },
  PressedOpenThread: { threadId: ThreadId },
  PressedRefreshDeliveries: { id: ScheduledTaskId },
  PressedCloseDeliveries: {},
  SucceededFetchDeliveries: {
    id: ScheduledTaskId,
    rows: Schema.Array(SettingsDataApi.DataWebhookDelivery),
  },
  FailedFetchDeliveries: { message: Schema.String },
  PressedShowDelivery: { deliveryId: ScheduledTaskWebhookDeliveryId },
  PressedBackToDeliveries: {},
  SucceededFetchDelivery: { detail: SettingsDataApi.DataWebhookDeliveryDetail },
  SucceededFetchProviderModels: {
    models: Schema.Array(SettingsDataApi.DataModelOption),
    modelSource: Schema.NullOr(SettingsDataApi.DataScheduledTaskModelSource),
  },
  FailedFetchProviderModels: {},
});
export type ScheduledTasksSettingsMessage = typeof ScheduledTasksSettingsMessage.Type;

class SaveScheduledTask extends Command.Service<SaveScheduledTask>()(
  "settingsData/SaveScheduledTask",
  {
    args: {
      input: ScheduledTaskUpsertInput,
      /** The environment of the task's project, which runs it. */
      environmentId: EnvironmentId,
      secret: Schema.NullOr(SigningSecret),
    },
    success: ScheduledTasksSettingsMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ input, environmentId, secret }) =>
        api.upsertScheduledTask({ ...input, environmentId }, secret).pipe(
          Effect.match({
            onSuccess: () => ScheduledTasksSettingsMessage.SucceededSaveScheduledTask(),
            onFailure: (error) =>
              ScheduledTasksSettingsMessage.FailedSaveScheduledTask({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** A task and the environment that runs it. */
const TaskRef = Schema.Struct({ environmentId: EnvironmentId, taskId: ScheduledTaskId });

/** The task `id` names in the listed tasks, with its environment. */
const taskRefOf = (model: ScheduledTasksSettingsModel, id: ScheduledTaskId) => {
  const task = model.tasks?.tasks.find((candidate) => candidate.id === id);
  return task === undefined ? null : { environmentId: task.environmentId, taskId: task.id };
};

class RunTaskAction extends Command.Service<RunTaskAction>()("settingsData/RunTaskAction", {
  args: { task: TaskRef, action: TaskAction },
  success: ScheduledTasksSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      const run = (task: typeof TaskRef.Type, action: TaskAction) => {
        switch (action) {
          case "enable":
            return api.setScheduledTaskEnabled({ task, enabled: true });
          case "disable":
            return api.setScheduledTaskEnabled({ task, enabled: false });
          case "run":
            return api.runScheduledTaskNow(task);
          case "delete":
            return api.deleteScheduledTask(task);
          case "rotate":
            return api.rotateWebhookToken(task);
        }
      };
      return ({ task, action }) => {
        const id = task.taskId;
        return run(task, action).pipe(
          Effect.match({
            onSuccess: () => ScheduledTasksSettingsMessage.SucceededRunTaskAction({ id, action }),
            onFailure: (error) =>
              ScheduledTasksSettingsMessage.FailedRunTaskAction({
                id,
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
      };
    }),
  );
}

class FetchWebhookDeliveries extends Command.Service<FetchWebhookDeliveries>()(
  "settingsData/FetchWebhookDeliveries",
  { args: { task: TaskRef }, success: ScheduledTasksSettingsMessage, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ task }) => {
        const id = task.taskId;
        return api.webhookDeliveries(task).pipe(
          Effect.match({
            onSuccess: (rows) =>
              ScheduledTasksSettingsMessage.SucceededFetchDeliveries({ id, rows }),
            onFailure: (error) =>
              ScheduledTasksSettingsMessage.FailedFetchDeliveries({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
      };
    }),
  );
}

class FetchWebhookDelivery extends Command.Service<FetchWebhookDelivery>()(
  "settingsData/FetchWebhookDelivery",
  {
    args: { task: TaskRef, deliveryId: ScheduledTaskWebhookDeliveryId },
    success: ScheduledTasksSettingsMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return (input) =>
        api.webhookDelivery(input).pipe(
          Effect.match({
            onSuccess: (detail) => ScheduledTasksSettingsMessage.SucceededFetchDelivery({ detail }),
            onFailure: (error) =>
              ScheduledTasksSettingsMessage.FailedFetchDeliveries({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

class SearchDestinationThreads extends Command.Service<SearchDestinationThreads>()(
  "settingsData/SearchDestinationThreads",
  {
    args: { query: Schema.String, projectId: Schema.NullOr(ProjectId) },
    success: ScheduledTasksSettingsMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ query, projectId }) =>
        api.searchThreads({ query, projectId }).pipe(
          Effect.match({
            onSuccess: (hits) =>
              ScheduledTasksSettingsMessage.SucceededSearchThreads({ query, hits }),
            onFailure: (error) =>
              ScheduledTasksSettingsMessage.FailedSearchThreads({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

class FetchProviderModels extends Command.Service<FetchProviderModels>()(
  "settingsData/FetchScheduledTaskModels",
  { args: {}, success: ScheduledTasksSettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return () =>
        Effect.all([api.providerModels, api.scheduledTaskModelSource]).pipe(
          Effect.match({
            onSuccess: ([models, modelSource]) =>
              ScheduledTasksSettingsMessage.SucceededFetchProviderModels({ models, modelSource }),
            onFailure: () => ScheduledTasksSettingsMessage.FailedFetchProviderModels(),
          }),
        );
    }),
  );
}

/** `?taskId=` opens that task's editor, as apps/web's scheduled-tasks route search does. */
class ReadTaskDeepLink extends Command.Service<ReadTaskDeepLink>()(
  "settingsData/ReadTaskDeepLink",
  { args: {}, success: ScheduledTasksSettingsMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const router = yield* Router.Router;
      return () =>
        Effect.sync(() => {
          const taskId = new URL(router.location().url, "http://local").searchParams.get("taskId");
          return ScheduledTasksSettingsMessage.CompletedReadDeepLink({
            // A URL value: `?taskId=` names a task only if the listed tasks have it.
            taskId: taskId?.trim() ? ScheduledTaskId.make(taskId.trim()) : null,
          });
        });
    }),
  );
}

/** Closing the editor drops `?taskId=`, so a reload or Back does not open it again. */
class DropTaskDeepLink extends Command.Service<DropTaskDeepLink>()(
  "settingsData/DropTaskDeepLink",
  { args: {}, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const router = yield* Router.Router;
      return () =>
        Effect.gen(function* () {
          const url = new URL(router.location().url, "http://local");
          if (!url.searchParams.has("taskId")) return Component.noop;
          url.searchParams.delete("taskId");
          yield* router.navigate(`${url.pathname}${url.search}${url.hash}`, { replace: true });
          return Component.noop;
        });
    }),
  );
}

const THREAD_MODE_CHOICES: ReadonlyArray<{
  readonly value: ScheduledTaskThreadMode;
  readonly label: string;
}> = [
  { value: "new_thread", label: msg("New thread each run") },
  { value: "continue", label: msg("One thread, continuing the conversation") },
  { value: "fresh_session", label: msg("One thread, fresh session each run") },
];

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const WEEKDAY_SHORT = [
  msg({ context: "two-letter Sunday" })`Su`,
  msg({ context: "two-letter Monday" })`Mo`,
  msg({ context: "two-letter Tuesday" })`Tu`,
  msg({ context: "two-letter Wednesday" })`We`,
  msg({ context: "two-letter Thursday" })`Th`,
  msg({ context: "two-letter Friday" })`Fr`,
  msg({ context: "two-letter Saturday" })`Sa`,
] as const;

const SCHEDULE_CHOICES: ReadonlyArray<{ readonly value: ScheduleMode; readonly label: string }> = [
  { value: "fixed", label: msg("At a time") },
  { value: "once", label: msg("Once") },
  { value: "interval", label: msg("Every interval") },
  { value: "webhook", label: msg("On webhook") },
];

/** apps/web's `Field`: a label (with an optional hint on its right) above the control. */
/**
 * apps/web's Base UI selects put a hidden form input after their trigger, which `space-y-1.5`
 * spaces like a row. The select here sits in a `display: contents` wrapper that takes no margin,
 * so this stands in for that 6px.
 */
const SelectFieldEnd = <M>(h: Html.H<M>) => h.span.attr("aria-hidden", "true").class("block h-1.5");

const FormField = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  label: string,
  children: C,
  hint?: string,
) =>
  h.div
    .class("space-y-1.5")
    .children(
      Label(h, { layout: "split" }).children(
        h.span.children(label),
        hint ? h.span.class("font-normal text-2xs text-muted-foreground/80").children(hint) : null,
      ),
      children,
    );

/**
 * apps/web's scheduledTaskDestinationRows: the current thread first, then the project's others
 * newest first, and the older ones the server's search finds that the shell leaves out.
 */
function destinationRows(
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly projectId: string;
    readonly title: string;
    readonly updatedAt: string;
  }>,
  hits: ReadonlyArray<SettingsDataApi.DataThreadHit>,
  target: {
    readonly projectId: string;
    readonly current: { readonly id: ThreadId; readonly title: string } | null;
    readonly query: string;
    readonly untitled: string;
  },
): ReadonlyArray<{ readonly id: ThreadId; readonly title: string }> {
  const listed = threads
    .filter(
      (thread) =>
        thread.projectId === target.projectId &&
        thread.id !== target.current?.id &&
        threadTitleMatchesQuery(thread.title, target.query),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const searched = hits.filter(
    (hit) =>
      hit.projectId === target.projectId &&
      hit.id !== target.current?.id &&
      !listed.some((thread) => thread.id === hit.id),
  );
  const others = [...listed, ...searched].map((thread) => ({
    id: thread.id,
    title: thread.title.trim() || target.untitled,
  }));
  return target.current !== null && threadTitleMatchesQuery(target.current.title, target.query)
    ? [target.current, ...others]
    : others;
}

/** An open editor takes a saved task's live update; see `rebaseTaskDraft`. */
const rebasedEditor = (
  model: ScheduledTasksSettingsModel,
  tasks: SettingsDataApi.DataScheduledTasks,
): Partial<ScheduledTasksSettingsModel> => {
  const { draft, draftBase } = model;
  const task =
    draft?.editingId == null
      ? undefined
      : tasks.tasks.find((entry) => entry.id === draft.editingId);
  if (draft === null || draftBase === null || task === undefined) return {};
  const rebased = rebaseTaskDraft({ base: draftBase, draft, kept: new Set(model.draftKept) }, task);
  return {
    draft: rebased.draft,
    draftBase: rebased.base,
    draftKept: [...(rebased.kept ?? [])].map(String),
  };
};

const updateDraft = (
  model: ScheduledTasksSettingsModel,
  f: (draft: TaskDraft) => TaskDraft,
): ScheduledTasksSettingsModel =>
  model.draft === null ? model : { ...model, draft: f(model.draft), draftError: null };

const TASK_TEMPLATE_ICONS: Record<ScheduledTaskTemplate["id"], LucideIconNode> = {
  "dependency-check": Package,
  "triage-issues": Inbox,
  "flaky-tests": FlaskConical,
};

const templateDraft = (template: ScheduledTaskTemplate): Partial<TaskDraft> =>
  template.schedule.type === "interval"
    ? { scheduleMode: "interval", intervalMinutes: String(template.schedule.everyMs / 60_000) }
    : {
        scheduleMode: "fixed",
        timeOfDay: template.schedule.timeOfDay,
        weekdays: template.schedule.weekdays ?? [],
      };

const TaskActionsRef = Html.ref("ScheduledTaskActions", "button");

/** A linked editor's opener is gone, so closing it focuses its task's actions, as apps/web. */
const focusTaskActions = (id: ScheduledTaskId) =>
  HtmlCommand.focus(TaskActionsRef.at(id), () => Component.noop);

const editorFor = (model: ScheduledTasksSettingsModel, draft: TaskDraft) => ({
  ...model,
  draft,
  draftBase: draft,
  draftKept: [],
  secret: null,
  draftError: null,
  deliveries: null,
  actionsMenuId: null,
  destinationOpen: false,
  threadQuery: "",
  threadHits: [],
  linkedEditor: false,
});

/** A draft with no model shows and saves the automatic one, as apps/web's picker does. */
const withShownModel = (
  draft: TaskDraft,
  models: ReadonlyArray<SettingsDataApi.DataModelOption>,
): TaskDraft => {
  if (draft.model !== "") return draft;
  const automatic = SettingsDataApi.resolveAutomaticModel(models);
  return automatic === null
    ? draft
    : { ...draft, modelInstanceId: automatic.instanceId, model: automatic.model };
};

/** apps/web's useThreadModelSelection: a bound task shows its thread's model, once known. */
const withBoundModel = (draft: TaskDraft, shells: ShellState | null): TaskDraft => {
  if (draft.threadId === null || shells === null) return draft;
  const thread = [
    ...shells.threads,
    ...(shells.unlistedThreads ?? []),
    ...(shells.archivedThreads ?? []),
  ].find((entry) => entry.id === draft.threadId);
  return thread === undefined
    ? draft
    : { ...draft, modelInstanceId: thread.provider, model: thread.model };
};

/** The picker's models as apps/web's; the task's own model stays listed though hidden after it was picked. */
const pickerModels = (
  models: ReadonlyArray<SettingsDataApi.DataModelOption>,
  source: SettingsDataApi.DataScheduledTaskModelSource | null,
  kept: TaskDraft,
): ReadonlyArray<SettingsDataApi.DataModelOption> =>
  SettingsDataApi.visibleDataModels(
    models,
    source?.settings.providerModelPreferences,
    kept.modelInstanceId === null ? null : { instanceId: kept.modelInstanceId, model: kept.model },
  );

/** The checkout whose default ref a new worktree with no base picked starts from. */
const automaticBaseRefArgs = (
  draft: TaskDraft | null,
  projects: ReadonlyArray<{ readonly id: string; readonly workspaceRoot: string }>,
) => {
  if (draft === null || draft.workspaceMode !== "worktree" || draft.baseRef.trim() !== "")
    return undefined;
  const cwd = projects.find((project) => project.id === draft.projectId)?.workspaceRoot;
  return cwd === undefined ? undefined : { cwd, query: "" };
};

export const ScheduledTasksSettings = Html.component({
  name: "ScheduledTasksSettings",
  props: SettingsSectionProps,
  model: ScheduledTasksSettingsModel,
  message: ScheduledTasksSettingsMessage,
  reads: { now: AppClock, i18n: I18n },
  queries: {
    // apps/web reads the shell's threads only while the destination list is open.
    shells: {
      query: LiveShells,
      args: ({ props, model }) => {
        const projectId = model.draft?.projectId;
        const environmentId = props.projects.find(
          (project) => project.id === projectId,
        )?.environmentId;
        return model.destinationOpen && environmentId !== undefined ? { environmentId } : undefined;
      },
      restore: false,
    },
    // apps/web: a new worktree with no base picked starts from the project's default ref.
    automaticBaseRefs: {
      query: ListBranches,
      args: ({ props, model }) => automaticBaseRefArgs(model.draft, props.projects),
      restore: false,
    },
    // A task bound to a thread runs on that thread's current model, which its picker shows.
    boundShells: {
      query: LiveShells,
      args: ({ props, model }) => {
        const draft = model.draft;
        const environmentId = props.projects.find(
          (project) => project.id === draft?.projectId,
        )?.environmentId;
        return draft?.threadId != null && environmentId !== undefined
          ? { environmentId }
          : undefined;
      },
      restore: false,
    },
  },
  // A delete confirm open when the page left history doesn't come back with it.
  restore: (model) => ({ ...model, confirming: null }),
})
  .make({
    init: ($) =>
      $.set({
        tasks: null,
        error: null,
        timestampFormat: "locale",
        draft: null,
        draftBase: null,
        draftKept: [],
        secret: null,
        draftError: null,
        saving: false,
        pending: [],
        actionsMenuId: null,
        deliveries: null,
        models: [],
        modelSource: null,
        destinationOpen: false,
        threadQuery: "",
        threadHits: [],
        deepLinkTaskId: null,
        linkedEditor: false,
        confirming: null,
      }).run(FetchProviderModels.make({}), ReadTaskDeepLink.make({})),
    update: {
      SucceededFetchProviderModels: ($, { models, modelSource }) =>
        $.evolve({ models, modelSource }),
      FailedFetchProviderModels: ($) => $.model,
      CompletedReadDeepLink: ($, { taskId }) => {
        const task = taskId ? $.model.tasks?.tasks.find((entry) => entry.id === taskId) : undefined;
        return task
          ? $.set({ ...editorFor($.model, taskToDraft(task)), linkedEditor: true })
          : $.evolve({ deepLinkTaskId: taskId });
      },
      ReceivedTasks: ($, { tasks }) => {
        const linked = $.model.deepLinkTaskId
          ? tasks.tasks.find((task) => task.id === $.model.deepLinkTaskId)
          : undefined;
        return linked
          ? $.set({
              ...editorFor($.model, taskToDraft(linked)),
              tasks,
              deepLinkTaskId: null,
              linkedEditor: true,
            })
          : $.evolve({ tasks, ...rebasedEditor($.model, tasks) });
      },
      FailedTasks: ($, { message }) =>
        $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
      ReceivedTimestampFormat: ($, { timestampFormat }) => $.evolve({ timestampFormat }),
      PressedNewTask: ($) =>
        $.set(editorFor($.model, newTaskDraft($.props.projects[0], $.model.modelSource))),
      PressedUseTemplate: ($, { index }) => {
        const template = SCHEDULED_TASK_TEMPLATES[index];
        const project = $.props.projects[0];
        if (template === undefined || project === undefined) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        return $.set(
          editorFor($.model, {
            ...newTaskDraft(project, $.model.modelSource),
            ...templateDraft(template),
            title: m(template.title),
            prompt: template.description,
          }),
        );
      },
      PressedEditTask: ($, { id }) => {
        const task = $.model.tasks?.tasks.find((candidate) => candidate.id === id);
        return task ? $.set(editorFor($.model, taskToDraft(task))) : $.model;
      },
      PressedCancelEditor: ($) => {
        const closed = $.evolve({
          draft: null,
          secret: null,
          draftError: null,
          linkedEditor: false,
        });
        const id = $.model.draft?.editingId;
        const dropped = closed.run(DropTaskDeepLink.make({}));
        return $.model.linkedEditor && id ? dropped.run(focusTaskActions(id)) : dropped;
      },
      RequestedCloseEditor: ($) => {
        if ($.model.saving) return $.model;
        const closed = $.evolve({
          draft: null,
          secret: null,
          draftError: null,
          linkedEditor: false,
        });
        const id = $.model.draft?.editingId;
        const dropped = closed.run(DropTaskDeepLink.make({}));
        return $.model.linkedEditor && id ? dropped.run(focusTaskActions(id)) : dropped;
      },
      UpdatedDraftField: ($, { field, value }) =>
        $.set(updateDraft($.model, (draft) => ({ ...draft, [field]: value }))),
      UpdatedSigningSecret: ($, { value }) =>
        $.evolve({ secret: Redacted.value(value).trim() === "" ? null : value }),
      SelectedDraftProject: ($, { projectId }) => {
        const project = $.props.projects.find((candidate) => candidate.id === projectId);
        if ($.model.draft?.projectId === projectId) return $.model;
        const saved = $.model.tasks?.tasks.find((task) => task.id === $.model.draft?.editingId);
        const home = saved !== undefined && saved.projectId === projectId ? saved : undefined;
        // Back in the task's own project, its saved thread and workspace return.
        const restored =
          home?.threadId && $.model.draft?.threadMode !== "new_thread" ? home.threadId : null;
        return $.set(
          updateDraft($.model, (draft) => ({
            ...draft,
            ...(home === undefined
              ? { baseRef: "", existingWorktreePath: "" }
              : workspaceDraft(home.workspaceStrategy)),
            projectId,
            threadId: restored,
            threadTitle: restored === null ? "" : draft.threadTitle,
            ...(draft.editingId === null && project
              ? draftModelFor(project, $.model.modelSource)
              : {}),
          })),
        );
      },
      // apps/web resets everything tied to the old machine: its project, thread, model and refs.
      SelectedDraftEnvironment: ($, { environmentId }) => {
        const project = $.props.projects.find(
          (candidate) => candidate.environmentId === environmentId,
        );
        if (project === undefined) return $.model;
        return $.set(
          updateDraft($.model, (draft) => ({
            ...draft,
            projectId: project.id,
            threadId: null,
            threadTitle: "",
            threadMode: "new_thread",
            ...draftModelFor(project, $.model.modelSource),
            baseRef: "",
            startFromOrigin: true,
            existingWorktreePath: "",
          })),
        );
      },
      SelectedScheduleMode: ($, { mode }) =>
        $.set(
          updateDraft($.model, (draft) => {
            const suggested =
              mode === "once" && draft.runAt === "" ? nextLocalHour(appClockMs($.reads.now)) : null;
            return {
              ...draft,
              scheduleMode: mode,
              // Keep the instant too, so an hour that repeats when clocks go back stays exact.
              ...(suggested === null ? {} : scheduledRunAtDraft(suggested.toISOString())),
              prompt:
                mode === "webhook" && draft.prompt.trim() === ""
                  ? defaultWebhookPrompt
                  : draft.prompt,
            };
          }),
        ),
      SelectedWorkspaceMode: ($, { mode }) =>
        $.set(updateDraft($.model, (draft) => ({ ...draft, workspaceMode: mode }))),
      SelectedDraftModel: ($, { instanceId, model }) =>
        $.set(
          updateDraft($.model, (draft) => ({
            ...draft,
            modelInstanceId: instanceId,
            model,
            modelOptions: [],
          })),
        ),
      ChangedDraftModelOptions: ($, { options }) =>
        $.set(updateDraft($.model, (draft) => ({ ...draft, modelOptions: options }))),
      SelectedModelInstance: ($, { instanceId }) =>
        $.set(updateDraft($.model, (draft) => ({ ...draft, modelInstanceId: instanceId }))),
      SelectedThreadMode: ($, { mode }) =>
        $.set(
          updateDraft($.model, (draft) =>
            mode === "new_thread"
              ? { ...draft, threadMode: mode, threadId: null, threadTitle: "" }
              : { ...draft, threadMode: mode },
          ),
        ),
      SelectedSendMode: ($, { mode }) =>
        $.set(updateDraft($.model, (draft) => ({ ...draft, sendMode: mode }))),
      SelectedSignatureEncoding: ($, { encoding }) =>
        $.set(updateDraft($.model, (draft) => ({ ...draft, signatureEncoding: encoding }))),
      PickedDaysToRun: ($, { days }) =>
        $.set(updateDraft($.model, (draft) => ({ ...draft, weekdays: days.toSorted() }))),
      ToggledDraftEnabled: ($) =>
        $.set(updateDraft($.model, (draft) => ({ ...draft, enabled: !draft.enabled }))),
      ToggledStartFromOrigin: ($) =>
        $.set(
          updateDraft($.model, (draft) => ({ ...draft, startFromOrigin: !draft.startFromOrigin })),
        ),
      ToggledSignature: ($) =>
        $.set(
          updateDraft($.model, (draft) => ({
            ...draft,
            signatureEnabled: !draft.signatureEnabled,
          })),
        ),
      PressedAddFilter: ($) =>
        $.set(
          updateDraft($.model, (draft) =>
            draft.filters.length >= MAX_WEBHOOK_FILTERS
              ? draft
              : { ...draft, filters: [...draft.filters, newFilterDraft()] },
          ),
        ),
      PressedRemoveFilter: ($, { id }) =>
        $.set(
          updateDraft($.model, (draft) => ({
            ...draft,
            filters: draft.filters.filter((filter) => filter.id !== id),
          })),
        ),
      UpdatedFilterPath: ($, { id, value }) =>
        $.set(
          updateDraft($.model, (draft) => ({
            ...draft,
            filters: draft.filters.map((filter) =>
              filter.id === id ? { ...filter, path: value } : filter,
            ),
          })),
        ),
      SelectedFilterOp: ($, { id, op }) =>
        $.set(
          updateDraft($.model, (draft) => ({
            ...draft,
            filters: draft.filters.map((filter) => (filter.id === id ? { ...filter, op } : filter)),
          })),
        ),
      UpdatedFilterValue: ($, { id, value }) =>
        $.set(
          updateDraft($.model, (draft) => ({
            ...draft,
            filters: draft.filters.map((filter) =>
              filter.id === id ? { ...filter, value } : filter,
            ),
          })),
        ),
      UpdatedThreadQuery: ($, { value }) => {
        const step = $.evolve({ threadQuery: value });
        return value.trim().length < 2
          ? step.evolve({ threadHits: [] })
          : step.run(
              SearchDestinationThreads.make({
                query: value,
                projectId:
                  $.props.projects.find((project) => project.id === $.model.draft?.projectId)?.id ??
                  null,
              }),
            );
      },
      SucceededSearchThreads: ($, { query, hits }) =>
        query === $.model.threadQuery ? $.evolve({ threadHits: hits }) : $.model,
      FailedSearchThreads: ($, { message }) =>
        $.evolve({ draftError: messagesFor($.reads.i18n.locale)(message) }),
      PickedDestinationThread: ($, { id, title }) =>
        $.set({
          ...updateDraft($.model, (draft) => ({ ...draft, threadId: id, threadTitle: title })),
          destinationOpen: false,
          threadQuery: "",
          threadHits: [],
        }),
      OpenedDestination: ($) => $.evolve({ destinationOpen: true }),
      ClosedDestination: ($) =>
        $.evolve({ destinationOpen: false, threadQuery: "", threadHits: [] }),
      PressedSaveTask: ($) => {
        const editing = $.model.draft;
        if (editing === null || $.model.saving) return $.model;
        // Until the project's refs load, the automatic base would save as `main`. A failed read
        // is asked again, so the save waits for it.
        const automatic = $.queries.automaticBaseRefs;
        const resolvesBase = automaticBaseRefArgs(editing, $.props.projects) !== undefined;
        if (resolvesBase && !AsyncResult.isSuccess(automatic)) return $.model;
        const draft =
          resolvesBase && AsyncResult.isSuccess(automatic)
            ? {
                ...editing,
                baseRef: scheduledTaskWorktreeBaseRef(editing.baseRef, automatic.value.refs),
              }
            : editing;
        const draftEnvironment = $.props.projects.find(
          (candidate) => candidate.id === draft.projectId,
        )?.environmentId;
        const result = draftToUpsert(
          withShownModel(draft, $.model.models),
          $.model.secret !== null,
          messagesFor($.reads.i18n.locale),
          draftEnvironment !== undefined &&
            ($.model.tasks?.gateScriptEnvironments.includes(draftEnvironment) ?? false),
          draftEnvironment !== undefined &&
            ($.model.tasks?.threadModeEnvironments.includes(draftEnvironment) ?? false),
          $.model.tasks?.tasks.find((task) => task.id === draft.editingId)?.schedule.type,
        );
        // apps/web reports each problem as an error toast and keeps the form as it is.
        if ("problems" in result) {
          const toast = (problem: DraftProblem, index: number) =>
            Toast.add({
              id: `scheduled-task-problem-${index}`,
              variant: "error",
              title: problem.title,
              description: problem.description,
            });
          const [first, ...rest] = result.problems;
          if (first === undefined) return $.model;
          return rest.reduce(
            (next, problem, index) => next.send(Toast.Owner, toast(problem, index + 1)),
            $.evolve({ draftError: null }).send(Toast.Owner, toast(first, 0)),
          );
        }
        const project = $.props.projects.find(
          (candidate) => candidate.id === result.input.projectId,
        );
        if (project === undefined) return $.model;
        return $.evolve({ saving: true, draftError: null }).run(
          SaveScheduledTask.make({
            input: result.input,
            environmentId: project.environmentId,
            secret:
              draft.signatureEnabled && draft.scheduleMode === "webhook" ? $.model.secret : null,
          }),
        );
      },
      SucceededSaveScheduledTask: ($) => {
        const closed = $.evolve({ saving: false, draft: null, secret: null, linkedEditor: false });
        const id = $.model.draft?.editingId;
        const dropped = closed.run(DropTaskDeepLink.make({}));
        return $.model.linkedEditor && id ? dropped.run(focusTaskActions(id)) : dropped;
      },
      FailedSaveScheduledTask: ($, { message }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ saving: false }).send(
          Toast.Owner,
          Toast.add({
            id: "scheduled-task-save",
            variant: "error",
            title: m(msg("Could not save scheduled task")),
            description: m(message),
          }),
        );
      },
      PressedTaskAction: ($, { id, action }) => {
        const task = taskRefOf($.model, id);
        return task === null || $.model.pending.includes(id)
          ? $.model
          : $.evolve({
              pending: (pending) => [...pending, id],
              error: null,
            }).run(RunTaskAction.make({ task, action }));
      },
      RequestedOpenTaskActions: ($, { id }) => $.evolve({ actionsMenuId: id }),
      RequestedCloseTaskActions: ($) => $.evolve({ actionsMenuId: null }),
      PickedTaskActionsItem: ($, { id, item }) => {
        const closed = $.evolve({ actionsMenuId: null });
        const task = $.model.tasks?.tasks.find((candidate) => candidate.id === id);
        if (task === undefined) return closed;
        const ref = { environmentId: task.environmentId, taskId: task.id };
        switch (item) {
          case "edit":
            return closed.set({ ...editorFor($.model, taskToDraft(task)), actionsMenuId: null });
          case "deliveries":
            return closed
              .evolve({
                deliveries: { taskId: id, rows: null, selectedId: null, selected: null },
                draft: null,
                secret: null,
              })
              .run(FetchWebhookDeliveries.make({ task: ref }));
          case "run":
            return $.model.pending.includes(id)
              ? closed
              : closed
                  .evolve({ pending: (pending) => [...pending, id], error: null })
                  .run(RunTaskAction.make({ task: ref, action: "run" }));
          case "delete": {
            const m = messagesFor($.reads.i18n.locale);
            const question = {
              title: m(msg`Delete "${{ title: task.title }}"?`),
              description: m(msg("This cannot be undone.")),
              destructive: true,
            };
            return closed.evolve({ confirming: ConfirmDialog.opened(question, id) });
          }
          default:
            return closed;
        }
      },
      PressedConfirmDeleteTask: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || !confirming.open) return $.model;
        const id = confirming.subject;
        const closed = $.evolve({ confirming: ConfirmDialog.closed });
        const task = taskRefOf($.model, id);
        return task === null || $.model.pending.includes(id)
          ? closed
          : closed
              .evolve({ pending: (pending) => [...pending, id], error: null })
              .run(RunTaskAction.make({ task, action: "delete" }));
      },
      CancelledDeleteTask: ($) => $.evolve({ confirming: ConfirmDialog.closed }),
      SucceededRunTaskAction: ($, { id, action }) =>
        $.evolve({
          pending: (pending) => pending.filter((candidate) => candidate !== id),
          draft: (draft) => (action === "delete" && draft?.editingId === id ? null : draft),
        }),
      FailedRunTaskAction: ($, { id, message }) =>
        $.evolve({
          pending: (pending) => pending.filter((candidate) => candidate !== id),
          error: messagesFor($.reads.i18n.locale)(message),
        }),
      // A task's thread lives in the task's environment.
      PressedOpenThread: ($, { threadId }) => {
        const task = $.model.tasks?.tasks.find((candidate) => candidate.threadId === threadId);
        return task === undefined || task.threadId === null
          ? $.model
          : $.run(
              Router.push(
                AppRoute,
                threadRoute({ environmentId: task.environmentId, threadId: task.threadId }),
              ).pipe(Command.asNoop),
            );
      },
      PressedRefreshDeliveries: ($, { id }) => {
        const task = taskRefOf($.model, id);
        return task === null
          ? $.model
          : $.evolve({
              deliveries: { taskId: id, rows: null, selectedId: null, selected: null },
              draft: null,
              secret: null,
            }).run(FetchWebhookDeliveries.make({ task }));
      },
      PressedCloseDeliveries: ($) => $.evolve({ deliveries: null }),
      SucceededFetchDeliveries: ($, { id, rows }) =>
        $.model.deliveries?.taskId === id
          ? $.evolve({ deliveries: { ...$.model.deliveries, rows } })
          : $.model,
      FailedFetchDeliveries: ($, { message }) =>
        $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
      PressedShowDelivery: ($, { deliveryId }) => {
        const deliveries = $.model.deliveries;
        const task = deliveries === null ? null : taskRefOf($.model, deliveries.taskId);
        if (deliveries === null || task === null) return $.model;
        return $.evolve({
          deliveries: { ...deliveries, selectedId: deliveryId, selected: null },
        }).run(FetchWebhookDelivery.make({ task, deliveryId }));
      },
      PressedBackToDeliveries: ($) =>
        $.evolve({
          deliveries: (deliveries) =>
            deliveries === null ? null : { ...deliveries, selectedId: null, selected: null },
        }),
      SucceededFetchDelivery: ($, { detail }) =>
        $.model.deliveries?.selectedId === detail.id
          ? $.evolve({ deliveries: { ...$.model.deliveries, selected: detail } })
          : $.model,
    },
    subscriptions: () => [
      Subscription.make(
        "scheduled-tasks",
        Stream.unwrap(
          Effect.map(SettingsDataApi.SettingsDataApi, (api) =>
            api.scheduledTasks.pipe(
              Stream.map((tasks) => ScheduledTasksSettingsMessage.ReceivedTasks({ tasks })),
              Stream.catch((error) =>
                Stream.make(
                  ScheduledTasksSettingsMessage.FailedTasks({
                    message: SettingsDataApi.dataErrorText(error),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "scheduled-tasks-timestamp-format",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.clientSettings.pipe(
              Stream.map((settings) => settings.timestampFormat),
              Stream.changes,
              Stream.map((timestampFormat) =>
                ScheduledTasksSettingsMessage.ReceivedTimestampFormat({ timestampFormat }),
              ),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const projects = h.props.projects;
      const providers = h.props.serverSummary?.providers ?? [];
      const tasks = model.tasks;
      const timeZone = tasks?.timeZone ?? null;
      const locale = h.reads.i18n.locale;
      const nowMs = appClockMs(h.reads.now);

      const taskRow = (task: ScheduledTask) => {
        const threadId = task.threadId;
        const busy = model.pending.includes(task.id);
        const isWebhook = task.schedule.type === "webhook";
        const when =
          task.blockedByPolicy !== undefined
            ? task.blockedByPolicy
            : !task.enabled
              ? m(msg("Paused"))
              : isWebhook
                ? m(msg("Listening"))
                : task.nextRunAt
                  ? m(msg`Next run ${{ time: formatScheduledRelative(task.nextRunAt, nowMs, m) }}`)
                  : m(msg("Not scheduled"));
        const menuIcon = (node: typeof Pencil) => LucideIcon(h, node, { size: 16 });
        return Settings.Row(h, {
          title: h.span.attr("dir", textDirection(task.title)).children(task.title),
          description: h.span.attr("dir", "auto").class("line-clamp-2").children(task.prompt),
          status: h.div.class("flex flex-wrap items-center gap-2").children(
            h.span.children(
              `${scheduleLabel(task.schedule, model.timestampFormat, timeZone, task.nextRunAt, m, locale)} · ${when}`,
            ),
            reportedScheduledRunStatus(task) === "queued"
              ? Badge(h, { variant: "outline" }).children(
                  m(msg({ context: "scheduled task run status" })`Queued`),
                )
              : task.lastRunStatus !== "never"
                ? Badge(h, { variant: RUN_STATUS_VARIANTS[task.lastRunStatus] }).children(
                    m(RUN_STATUS_LABELS[task.lastRunStatus]),
                  )
                : null,
            threadId !== null && scheduledTaskThreadMode(task) !== "new_thread"
              ? h.button
                  .attr("type", "button")
                  .class(
                    "max-w-64 cursor-pointer truncate underline underline-offset-2 hover:text-foreground",
                  )
                  .on("click", () => ScheduledTasksSettingsMessage.PressedOpenThread({ threadId }))
                  .children(m(msg("Open thread")))
              : null,
            task.lastRunError ? h.span.class("text-destructive").children(task.lastRunError) : null,
          ),
          control: h.div.class("flex items-center gap-2").children(
            Switch(h, {
              checked: task.enabled,
              label: m(msg`Enable ${{ title: task.title }}`),
              disabled: busy,
              onToggle: ScheduledTasksSettingsMessage.PressedTaskAction({
                id: task.id,
                action: task.enabled ? "disable" : "enable",
              }),
            }),
            Menu.Root(h, {
              key: `actions-${task.id}`,
              props: {
                open: model.actionsMenuId === task.id,
                align: "end",
                items: [
                  { value: "edit", label: m(msg("Edit")) },
                  isWebhook
                    ? { value: "deliveries", label: m(msg("Deliveries")) }
                    : { value: "run", label: m(msg("Run now")) },
                  {
                    value: "delete",
                    label: m(msg({ context: "verb, delete the scheduled task" })`Delete`),
                  },
                ],
              },
              onEmit: Menu.events(h, {
                onOpen: () =>
                  ScheduledTasksSettingsMessage.RequestedOpenTaskActions({ id: task.id }),
                onClose: () => ScheduledTasksSettingsMessage.RequestedCloseTaskActions(),
                onPick: (item) =>
                  ScheduledTasksSettingsMessage.PickedTaskActionsItem({ id: task.id, item }),
              }),
              view: (menu) =>
                h.span.class("inline-flex").children(
                  Button(h, {
                    variant: "ghost",
                    size: "icon-sm",
                    disabled: busy,
                    element: menu.trigger({ element: h.button.ref(TaskActionsRef.at(task.id)) }),
                  })
                    .attr("aria-label", m(msg`Actions for ${{ title: task.title }}`))
                    .children(menuIcon(Ellipsis)),
                  Menu.Popup(h, menu).children(
                    Menu.Item(h, menu, { value: "edit" }).children(
                      menuIcon(Pencil),
                      m(msg("Edit")),
                    ),
                    isWebhook
                      ? Menu.Item(h, menu, { value: "deliveries" }).children(
                          menuIcon(Inbox),
                          m(msg("Deliveries")),
                        )
                      : Menu.Item(h, menu, { value: "run" }).children(
                          menuIcon(Play),
                          m(msg("Run now")),
                        ),
                    Menu.Separator(h, menu),
                    Menu.Item(h, menu, { value: "delete" }).children(
                      menuIcon(Trash2),
                      m(msg({ context: "verb, delete the scheduled task" })`Delete`),
                    ),
                  ),
                ),
            }),
          ),
        }).key(task.id);
      };

      const editor = (draft: TaskDraft) => {
        const editing = draft.editingId
          ? (tasks?.tasks.find((task) => task.id === draft.editingId) ?? null)
          : null;
        const missing = draft.editingId !== null && editing === null;
        const automaticBaseRefLoading =
          automaticBaseRefArgs(draft, projects) !== undefined &&
          !AsyncResult.isSuccess(h.queries.automaticBaseRefs);
        // A task runs where its project lives.
        const draftEnvironment =
          projects.find((project) => project.id === draft.projectId)?.environmentId ??
          h.props.serverSummary?.environmentId ??
          null;
        // One choice per environment; the primary's rows carry no label of their own.
        const environments = projects.flatMap((project, index) =>
          projects.findIndex((other) => other.environmentId === project.environmentId) === index
            ? [
                {
                  value: project.environmentId,
                  label:
                    project.environmentLabel ??
                    h.props.serverSummary?.environmentLabel ??
                    m(msg("Unavailable environment")),
                },
              ]
            : [],
        );
        const environmentProjects = projects.filter(
          (project) => project.environmentId === draftEnvironment,
        );
        const text = (field: DraftTextField) => (value: string) =>
          ScheduledTasksSettingsMessage.UpdatedDraftField({ field, value });
        const field = (
          field: DraftTextField,
          label: string,
          options: {
            readonly placeholder?: string;
            readonly type?: string;
            readonly width?: string;
            readonly range?: readonly [number, number];
            /** apps/web's field label wraps its hint, so the hint is part of the name. */
            readonly hint?: string;
          } = {},
        ) =>
          Input(h, { value: draft[field], width: options.width, onUpdate: text(field) })
            .attr("type", options.type ?? "text")
            .attr("aria-label", options.hint ? `${label} ${options.hint}` : label)
            .attr("min", options.range ? String(options.range[0]) : undefined)
            .attr("max", options.range ? String(options.range[1]) : undefined)
            .attr("placeholder", options.placeholder);
        const providerChoices = [
          ...providers.map((provider) => ({
            value: provider.instanceId,
            label: provider.displayName,
          })),
          ...(draft.modelInstanceId &&
          !providers.some((provider) => provider.instanceId === draft.modelInstanceId)
            ? [{ value: draft.modelInstanceId, label: draft.modelInstanceId }]
            : []),
        ];
        const secretText = model.secret === null ? "" : Redacted.value(model.secret);
        const zone = scheduleTimeZoneLabel(timeZone ?? undefined, null);
        const switchRow = (
          title: string,
          description: string,
          checked: boolean,
          onToggle: ScheduledTasksSettingsMessage,
        ) =>
          h.div
            .class("flex items-center justify-between gap-4")
            .children(
              h.div
                .class("min-w-0 space-y-1")
                .children(
                  Label(h).children(title),
                  h.p.class("text-sm text-muted-foreground").children(description),
                ),
              Switch(h, { checked, label: title, onToggle }),
            );
        const threadDetail =
          draft.threadMode === "new_thread"
            ? m(msg("Each run starts a new thread with the workspace and model below."))
            : draft.threadId === null
              ? draft.threadMode === "continue"
                ? m(
                    msg(
                      "The first run starts a thread with the workspace and model below. Later runs continue that conversation.",
                    ),
                  )
                : m(
                    msg(
                      "The first run starts a thread with the workspace and model below. Later runs post there, each in a fresh session without earlier runs' context.",
                    ),
                  )
              : draft.threadMode === "continue"
                ? m(
                    msg(
                      "Each run continues this conversation, in its workspace and with its current model.",
                    ),
                  )
                : m(
                    msg(
                      "Each run starts a fresh session in this thread, without earlier runs' context.",
                    ),
                  );

        const shown = withBoundModel(
          withShownModel(draft, model.models),
          Option.getOrNull(AsyncResult.value(h.queries.boundShells)),
        );
        const offersThreadModes =
          draftEnvironment !== null &&
          (tasks?.threadModeEnvironments.includes(draftEnvironment) ?? false);
        // Without thread modes there is no way back to a new thread each run, so stay read-only.
        const destinationDisabled = model.saving || !offersThreadModes;
        const currentThreadLabel = draft.threadId
          ? draft.threadTitle.trim() || m(msg`Thread ${{ id: draft.threadId }}`)
          : draft.threadMode === "new_thread"
            ? m(msg("New thread each run"))
            : m(msg("Started by the first run"));
        const destinationRowsShown = destinationRows(
          Option.getOrNull(AsyncResult.value(h.queries.shells))?.threads ?? [],
          model.threadHits,
          {
            projectId: draft.projectId ?? "",
            current:
              draft.threadId === null ? null : { id: draft.threadId, title: currentThreadLabel },
            query: model.threadQuery,
            untitled: m(msg("Untitled thread")),
          },
        );
        const destinationItems = destinationRowsShown.map((row) => ({
          value: row.id,
          label: row.title,
        }));
        const destination = FormField(h, m(msg("Destination")), [
          offersThreadModes
            ? // SettingsSelect draws a `display: contents` wrapper, which drops space-y's margin.
              h.div.children(
                SettingsSelect(h, {
                  key: "destination-mode",
                  width: "w-full",
                  label: m(msg("Destination")),
                  value: draft.threadMode,
                  options: THREAD_MODE_CHOICES.map((choice) => ({
                    ...choice,
                    label: m(choice.label),
                  })),
                  onChange: (mode) => ScheduledTasksSettingsMessage.SelectedThreadMode({ mode }),
                }),
              )
            : null,
          draft.threadMode === "new_thread"
            ? null
            : Combobox.Root(h, {
                key: "destination-thread",
                props: {
                  open: model.destinationOpen && !destinationDisabled,
                  inputValue: model.threadQuery,
                  items: destinationItems,
                  filteredItems: destinationItems,
                  filter: "none",
                  value: draft.threadId,
                  autoHighlight: true,
                  inputInPopup: true,
                  disabled: destinationDisabled,
                },
                onEmit: Combobox.events(h, {
                  onOpen: () => ScheduledTasksSettingsMessage.OpenedDestination(),
                  onClose: () => ScheduledTasksSettingsMessage.ClosedDestination(),
                  onPick: (value) => {
                    const row = destinationRowsShown.find((candidate) => candidate.id === value);
                    return row === undefined || row.id === draft.threadId
                      ? ScheduledTasksSettingsMessage.ClosedDestination()
                      : ScheduledTasksSettingsMessage.PickedDestinationThread({
                          id: row.id,
                          title: row.title,
                        });
                  },
                  onInputValue: (value) =>
                    ScheduledTasksSettingsMessage.UpdatedThreadQuery({ value }),
                }),
                view: (combobox) =>
                  h.div.class("contents").children(
                    combobox
                      .trigger(
                        h.button.class(
                          buttonClass({ variant: "outline", size: "sm" }),
                          "w-full justify-between",
                        ),
                      )
                      .attr(
                        "aria-label",
                        offersThreadModes ? m(msg("Destination thread")) : m(msg("Destination")),
                      )
                      .children(
                        LucideIcon(h, MessageSquare, { size: 14 }).attr(
                          "class",
                          "size-3.5 shrink-0 text-muted-foreground",
                        ),
                        h.span
                          .class("min-w-0 flex-1 truncate text-left")
                          .attr("dir", textDirection(currentThreadLabel))
                          .children(currentThreadLabel),
                        LucideIcon(h, ChevronDown, { size: 14 }).attr(
                          "class",
                          "size-3.5 shrink-0 text-muted-foreground",
                        ),
                      ),
                    Combobox.Content(h, combobox, {
                      empty: m(msg("No threads found.")),
                      resolve: m,
                      before: h.div.class("border-b p-1").children(
                        combobox.input(
                          h.input
                            .attr("type", "search")
                            .attr("aria-label", m(msg("Search threads")))
                            .attr("placeholder", m(msg("Search all threads...")))
                            .class(
                              "h-8 w-full rounded-md bg-transparent px-2 text-sm outline-none placeholder:text-muted-foreground/72",
                            ),
                        ),
                      ),
                      children: combobox.items.map(({ value, label }) =>
                        Combobox.Item(h, combobox, { value, label }),
                      ),
                    }),
                  ),
              }),
          h.div
            .class("space-y-1 text-sm")
            .children(
              h.p.class("text-muted-foreground").children(threadDetail),
              draft.threadMode === "new_thread"
                ? null
                : h.p
                    .class("text-muted-foreground")
                    .children(m(msg("Deleting the thread also deletes this task."))),
            ),
        ]);

        const webhookFields = h.div.class("space-y-4").children(
          editing?.webhook
            ? h.div.class("flex items-center gap-2").children(
                Input(h, { value: editing.webhook.url ?? editing.webhook.path })
                  .attr("readonly", "")
                  .attr("aria-label", m(msg("Webhook URL"))),
                Button(h, {
                  variant: "outline",
                  size: "sm",
                  disabled: model.pending.includes(editing.id),
                  onPress: ScheduledTasksSettingsMessage.PressedTaskAction({
                    id: editing.id,
                    action: "rotate",
                  }),
                }).children(m(msg({ context: "verb, replace the webhook URL" })`Rotate`)),
              )
            : h.p
                .class("text-sm text-muted-foreground")
                .children(m(msg("The URL appears after you save."))),
          editing?.webhook?.url != null &&
            hasCloudPublicConfig() &&
            editing.environmentId === h.props.serverSummary?.environmentId
            ? WebhookDeliveryMode(h, { props: { environmentId: editing.environmentId } })
            : null,
          h.p
            .class("text-xs text-muted-foreground")
            .children(
              m(
                msg`Each request runs the prompt. Use ${{ bodyPath: "{{body.path}}" }}, ${{ headerName: "{{headers.name}}" }}, ${{ queryName: "{{query.name}}" }}, ${{ body: "{{body}}" }} or ${{ request: "{{request}}" }} in the prompt; only what it names reaches the agent.`,
              ),
            ),
          FormField(
            h,
            m(msg("Skip requests older than")),
            [
              field("maxDeliveryAgeMinutes", m(msg("Skip requests older than")), {
                hint: m(msg("minutes, optional")),
                type: "number",
                placeholder: m(msg("Run every request")),
                range: [1, MAX_WEBHOOK_DELIVERY_AGE_MINUTES],
              }),
            ],
            m(msg("minutes, optional")),
          ),
          h.div.class("space-y-2").children(
            h.div.class("flex items-center justify-between gap-2").children(
              h.div
                .class("min-w-0 space-y-1")
                .children(
                  Label(h).children(m(msg("Filters"))),
                  h.p
                    .class("text-sm text-muted-foreground")
                    .children(
                      m(
                        msg(
                          "Run only when every filter matches. Other requests are logged as filtered. Separate “is one of” values with commas; a value can't contain a comma.",
                        ),
                      ),
                    ),
                ),
              Button(h, {
                variant: "outline",
                size: "sm",
                disabled: draft.filters.length >= MAX_WEBHOOK_FILTERS,
                onPress: ScheduledTasksSettingsMessage.PressedAddFilter(),
              })
                .class("shrink-0")
                .children(Icons.plus(h, 14), m(msg("Add filter"))),
            ),
            ...draft.filters.map((filter, index) =>
              h.div
                .key(filter.id)
                .class("space-y-2 pt-1")
                .children(
                  h.div.class("flex items-center gap-2").children(
                    Input(h, {
                      value: filter.path,
                      onUpdate: (value) =>
                        ScheduledTasksSettingsMessage.UpdatedFilterPath({ id: filter.id, value }),
                    })
                      .attr("aria-label", m(msg`Filter ${{ number: index + 1 }} path`))
                      .attr("dir", "ltr")
                      .attr("placeholder", "body.action")
                      .class("min-w-0 flex-1"),
                    Button(h, {
                      variant: "ghost",
                      size: "icon-sm",
                      onPress: ScheduledTasksSettingsMessage.PressedRemoveFilter({ id: filter.id }),
                    })
                      .attr("aria-label", m(msg`Remove filter ${{ number: index + 1 }}`))
                      .children(Icons.trash(h, 16)),
                  ),
                  h.div.class("flex items-center gap-2").children(
                    SettingsSelect(h, {
                      key: `filter-op-${filter.id}`,
                      width: "w-44 shrink-0",
                      label: m(msg`Filter ${{ number: index + 1 }} test`),
                      value: filter.op,
                      options: webhookFilterOpChoices(m),
                      onChange: (op) =>
                        ScheduledTasksSettingsMessage.SelectedFilterOp({ id: filter.id, op }),
                    }),
                    filter.op === "exists"
                      ? null
                      : Input(h, {
                          value: filter.value,
                          onUpdate: (value) =>
                            ScheduledTasksSettingsMessage.UpdatedFilterValue({
                              id: filter.id,
                              value,
                            }),
                        })
                          .attr("aria-label", m(msg`Filter ${{ number: index + 1 }} value`))
                          // oxlint-disable-next-line t3code/no-untranslated-copy -- webhook action values, matched literally
                          .attr("placeholder", filter.op === "in" ? "opened, reopened" : "opened")
                          .class("min-w-0 flex-1"),
                  ),
                ),
            ),
          ),
          FormField(
            h,
            m(msg("Duplicate request key")),
            [
              field("replayKey", m(msg("Duplicate request key")), {
                hint: m(msg("template, optional")),
                placeholder: "{{headers.delivery-id}}",
              }),
            ],
            m(msg("template, optional")),
          ),
          h.p
            .class("text-xs text-muted-foreground")
            .children(m(msg("Requests with the same key run only once within 7 days."))),
          FormField(
            h,
            m(msg("Coalesce key")),
            [
              field("coalesceKey", m(msg("Coalesce key")), {
                hint: m(msg("template, optional")),
                placeholder: "{{body.id}}",
              }),
            ],
            m(msg("template, optional")),
          ),
          FormField(
            h,
            m(msg("Coalesce window")),
            [
              field("coalesceWindowSeconds", m(msg("Coalesce window")), {
                hint: m(msg("seconds, 10–3600")),
                type: "number",
                placeholder: "120",
                range: [10, 3600],
              }),
            ],
            m(msg("seconds, 10–3600")),
          ),
          h.p
            .class("text-xs text-muted-foreground")
            .children(
              m(
                msg(
                  "Coalescing runs the latest payload once when the window from the first delivery closes. Empty keys run normally.",
                ),
              ),
            ),
          switchRow(
            m(msg("Require signature")),
            m(msg("Reject requests without a valid HMAC-SHA256 signature of the body.")),
            draft.signatureEnabled,
            ScheduledTasksSettingsMessage.ToggledSignature(),
          ),
          draft.signatureEnabled
            ? h.div.class("grid gap-3 sm:grid-cols-2").children(
                FormField(h, m(msg("Header")), [field("signatureHeader", m(msg("Header")))]),
                FormField(h, m(msg("Prefix")), [
                  field("signaturePrefix", m(msg("Prefix")), {
                    placeholder: m(msg("None")),
                  }),
                ]),
                FormField(h, m(msg("Encoding")), [
                  SettingsSelect(h, {
                    key: "signature-encoding",
                    width: "w-full",
                    label: m(msg("Encoding")),
                    value: draft.signatureEncoding,
                    options: [
                      { value: "hex", label: "hex" },
                      { value: "base64", label: "base64" },
                    ],
                    onChange: (encoding) =>
                      ScheduledTasksSettingsMessage.SelectedSignatureEncoding({ encoding }),
                  }),
                ]),
                FormField(h, m(msg("Secret")), [
                  Input(h, {
                    value: secretText,
                    onUpdate: (value) =>
                      ScheduledTasksSettingsMessage.UpdatedSigningSecret({
                        value: Redacted.make(value),
                      }),
                  })
                    .attr("type", "password")
                    .attr("aria-label", m(msg("Secret")))
                    .attr("autocomplete", "off")
                    .attr(
                      "placeholder",
                      draft.hasStoredSecret ? m(msg("Unchanged")) : m(msg("Shared secret")),
                    ),
                ]),
              )
            : null,
        );

        const scheduleFields =
          draft.scheduleMode === "webhook"
            ? webhookFields
            : draft.scheduleMode === "once"
              ? h.div.class("flex items-center gap-2").children(
                  Label(h).children(m(msg({ context: "a date and time" })`Run on`)),
                  field("runAt", m(msg({ context: "a date and time" })`Run on`), {
                    type: "datetime-local",
                    width: "w-56",
                  }),
                )
              : draft.scheduleMode === "fixed"
                ? h.div.class("flex flex-wrap items-center gap-3").children(
                    h.div.class("flex items-center gap-2").children(
                      Label(h).children(m(msg("Run at"))),
                      field("timeOfDay", m(msg("Run at")), { type: "time", width: "w-32" }),
                      zone === undefined
                        ? null
                        : h.span.class("text-xs text-muted-foreground").children(zone),
                      h.span.class("text-xs text-muted-foreground").children(
                        m(
                          msg({
                            context:
                              "between the run time and the weekday buttons, as in Run at 9:00 on Mon Wed",
                          })`on`,
                        ),
                      ),
                    ),
                    ToggleGroup.Root(h, {
                      key: "days-to-run",
                      props: {
                        multiple: true,
                        value: draft.weekdays.map(String),
                        items: WEEKDAY_ORDER.map((day) => ({ value: String(day) })),
                      },
                      onEmit: ({ value }) =>
                        value.length === 0
                          ? undefined
                          : ScheduledTasksSettingsMessage.PickedDaysToRun({
                              days: value.map(Number),
                            }),
                      view: (toggleGroup) =>
                        ToggleGroup.List(h, toggleGroup, { variant: "outline" })
                          .attr("aria-label", m(msg("Days to run")))
                          .children(
                            WEEKDAY_ORDER.map((day) =>
                              ToggleGroup.Item(h, toggleGroup, {
                                value: String(day),
                                variant: "outline",
                                size: "sm",
                              })
                                .key(String(day))
                                .attr("aria-label", weekdayShortLabel(day, locale))
                                .children(m(WEEKDAY_SHORT[day])),
                            ),
                          ),
                    }),
                  )
                : h.div.class("flex items-center gap-2").children(
                    Label(h).children(m(msg("Run every"))),
                    field("intervalMinutes", m(msg("Run every")), {
                      type: "number",
                      width: "w-24",
                    }),
                    h.span
                      .class("text-xs text-muted-foreground")
                      .children(
                        m(
                          msg`${plural(
                            { count: Number(draft.intervalMinutes) },
                            { one: "minute", other: "minutes" },
                          )}`,
                        ),
                      ),
                  );

        return Dialog.Root(h, {
          key: "scheduled-task-editor",
          // A stray click outside would discard the unsaved draft; Escape and Cancel still close it.
          props: { open: true, disablePointerDismissal: true, finalFocus: !model.linkedEditor },
          onEmit: Dialog.events(h, {
            onClose: () => ScheduledTasksSettingsMessage.RequestedCloseEditor(),
          }),
          view: (dialog) =>
            Dialog.Content(h, dialog, {
              size: "xl",
              resolve: m,
              children: [
                Dialog.Header(h).children(
                  Dialog.Title(h, dialog).children(
                    draft.editingId ? m(msg("Edit task")) : m(msg("New task")),
                  ),
                  Dialog.Description(h, dialog).children(
                    m(
                      msg(
                        "Run a prompt automatically on an interval, at a fixed time, once at a set date, or when a webhook is called.",
                      ),
                    ),
                  ),
                ),
                Dialog.Panel(h).children(
                  // A fieldset defaults to min-width: min-content, which lets one wide control widen the form.
                  h.fieldset
                    .attr("disabled", model.saving ? "" : undefined)
                    .class("min-w-0 space-y-5")
                    .children(
                      missing
                        ? h.p
                            .attr("role", "status")
                            .class("text-xs text-destructive")
                            .children(m(msg("This scheduled task no longer exists.")))
                        : null,
                      FormField(h, m(msg("Runs on")), [
                        ScheduledTaskEnvironmentSelect(h, {
                          key: "draft-environment",
                          props: {
                            label: m(msg("Runs on")),
                            value: draftEnvironment,
                            disabled: draft.editingId !== null || model.saving,
                            choices: environments.map((environment) => ({
                              ...environment,
                              // The section knows the machine kind of the environment in scope;
                              // others read as servers, as the settings environment list does.
                              machine:
                                environment.value ===
                                (h.props.environmentId ?? h.props.serverSummary?.environmentId)
                                  ? (h.props.machine ?? "server")
                                  : "server",
                            })),
                          },
                          onEmit: {
                            Picked: ({ environmentId }) =>
                              ScheduledTasksSettingsMessage.SelectedDraftEnvironment({
                                environmentId,
                              }),
                          },
                        }),
                        SelectFieldEnd(h),
                      ]),
                      FormField(h, m(msg("Name")), [
                        field("title", m(msg("Name")), {
                          placeholder: m(msg("e.g. Check for Sentry issues")),
                        }).attr("dir", textDirection(draft.title)),
                      ]),
                      destination,
                      // apps/web: how a run reaches the thread it continues while that works.
                      draft.threadMode === "continue" &&
                        draftEnvironment !== null &&
                        (tasks?.sendModeEnvironments.includes(draftEnvironment) ?? false) &&
                        FormField(
                          h,
                          m(msg({ context: "how a scheduled task sends its prompt" })`Delivery`),
                          [
                            h.div.children(
                              SettingsSelect(h, {
                                key: "draft-send-mode",
                                width: "w-full",
                                label: m(
                                  msg({
                                    context: "how a scheduled task sends its prompt",
                                  })`Delivery`,
                                ),
                                value: draft.sendMode,
                                options: SCHEDULED_TASK_SEND_MODES.map((mode) => ({
                                  value: mode,
                                  label: m(SCHEDULED_TASK_SEND_MODE_COPY[mode].label),
                                })),
                                onChange: (mode) =>
                                  ScheduledTasksSettingsMessage.SelectedSendMode({ mode }),
                              }),
                            ),
                            h.p
                              .class("text-xs text-muted-foreground")
                              .children(
                                m(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].description),
                              ),
                          ],
                        ),
                      h.div.class("grid gap-3 sm:grid-cols-2").children(
                        FormField(h, m(msg("Project")), [
                          projects.length === 0
                            ? h.p
                                .class("text-sm text-muted-foreground")
                                .children(m(msg("Add a project to schedule tasks.")))
                            : SettingsSelect(h, {
                                key: "draft-project",
                                width: "w-full",
                                label: m(msg("Project")),
                                value: draft.projectId,
                                options: environmentProjects.map((project) => ({
                                  value: project.id,
                                  label: project.title,
                                  // apps/web tells same-named projects apart by their folder.
                                  ...(projects.some(
                                    (other) => other !== project && other.title === project.title,
                                  )
                                    ? { description: project.workspaceRoot }
                                    : {}),
                                })),
                                onChange: (projectId) =>
                                  ScheduledTasksSettingsMessage.SelectedDraftProject({ projectId }),
                              }),
                          SelectFieldEnd(h),
                        ]),
                        FormField(h, m(msg("Workspace")), [
                          SettingsSelect(h, {
                            key: "draft-workspace",
                            width: "w-full",
                            label: m(msg("Workspace")),
                            value: draft.workspaceMode,
                            options: [
                              { value: "worktree", label: m(msg("Create a new worktree")) },
                              { value: "root", label: m(msg("Use the project checkout")) },
                              {
                                value: "existing_worktree",
                                label: m(msg("Use a specific checkout")),
                              },
                            ],
                            onChange: (mode) =>
                              ScheduledTasksSettingsMessage.SelectedWorkspaceMode({ mode }),
                          }),
                          SelectFieldEnd(h),
                        ]),
                      ),
                      draft.workspaceMode === "worktree"
                        ? FormField(h, m(msg("Base branch")), [
                            DataBranchPicker(h, {
                              key: `base-ref:${draft.projectId}`,
                              props: {
                                label: m(msg("Base branch")),
                                cwd:
                                  projects.find((project) => project.id === draft.projectId)
                                    ?.workspaceRoot ?? null,
                                value: draft.baseRef,
                                startFromOrigin: draft.startFromOrigin,
                                disabled: model.saving,
                              },
                              onEmit: {
                                Picked: ({ name }) =>
                                  ScheduledTasksSettingsMessage.UpdatedDraftField({
                                    field: "baseRef",
                                    value: name,
                                  }),
                                Toggled: () =>
                                  ScheduledTasksSettingsMessage.ToggledStartFromOrigin(),
                              },
                            }),
                            SelectFieldEnd(h),
                          ])
                        : null,
                      draft.workspaceMode === "existing_worktree"
                        ? FormField(h, m(msg("Checkout path")), [
                            field("existingWorktreePath", m(msg("Checkout path")), {
                              placeholder: "/path/to/checkout",
                            }),
                          ])
                        : null,
                      FormField(h, m(msg("Prompt")), [
                        Textarea(h)
                          .attr("aria-label", m(msg("Prompt")))
                          .attr("dir", markdownProseDirection(draft.prompt))
                          .attr(
                            "placeholder",
                            m(msg("What should the agent do each time this runs?")),
                          )
                          .class("max-h-64 overflow-y-auto")
                          .value(draft.prompt)
                          .on("input", ({ value }) => text("prompt")(value)),
                      ]),
                      FormField(h, m(msg("Model")), [
                        h.div.class("flex flex-wrap items-center gap-1.5").children(
                          model.models.length > 0
                            ? DataModelPicker(h, {
                                key: "draft-model",
                                props: {
                                  label: m(msg("Model")),
                                  value:
                                    shown.model === "" || shown.modelInstanceId === null
                                      ? null
                                      : { instanceId: shown.modelInstanceId, model: shown.model },
                                  models: pickerModels(model.models, model.modelSource, shown),
                                  optionValues: draft.modelOptions,
                                  // A bound thread keeps its own model; the saved one only seeds new threads.
                                  showOptions: draft.threadId === null,
                                  optionsLabel: m(
                                    msg`${{ model: m(msg("Model")) }} ${{
                                      option: m(
                                        msg({ context: "heading for model options" })`Options`,
                                      ),
                                    }}`,
                                  ),
                                },
                                onEmit: {
                                  PickedModel: ({ instanceId, model: picked }) =>
                                    ScheduledTasksSettingsMessage.SelectedDraftModel({
                                      instanceId,
                                      model: picked,
                                    }),
                                  ChangedOptions: ({ options }) =>
                                    ScheduledTasksSettingsMessage.ChangedDraftModelOptions({
                                      options,
                                    }),
                                },
                              })
                            : [
                                providerChoices.length > 0
                                  ? SettingsSelect(h, {
                                      key: "draft-provider",
                                      label: m(msg("Provider")),
                                      value: draft.modelInstanceId,
                                      options: providerChoices,
                                      onChange: (instanceId) =>
                                        ScheduledTasksSettingsMessage.SelectedModelInstance({
                                          instanceId,
                                        }),
                                    })
                                  : null,
                                field("model", m(msg("Model")), {
                                  placeholder: m(msg("Model")),
                                  width: "w-44",
                                }),
                              ],
                        ),
                      ]),
                      h.div.class("space-y-3").children(
                        h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                          Label(h).children(m(msg("Schedule"))),
                          SegmentedControl(h, {
                            key: "schedule-type",
                            label: m(msg("Schedule type")),
                            value: draft.scheduleMode,
                            options: SCHEDULE_CHOICES.map((choice) => ({
                              ...choice,
                              label: m(choice.label),
                            })),
                            onChange: (mode) =>
                              ScheduledTasksSettingsMessage.SelectedScheduleMode({ mode }),
                          }),
                        ),
                        scheduleFields,
                      ),
                      draftEnvironment !== null &&
                        (tasks?.gateScriptEnvironments.includes(draftEnvironment) ?? false) &&
                        draft.scheduleMode !== "webhook"
                        ? h.div.class("space-y-2").children(
                            FormField(
                              h,
                              m(msg("Gate script")),
                              [
                                field("gateScript", m(msg("Gate script")), {
                                  hint: m(msg("optional")),
                                  placeholder: scheduledTaskGateScriptExample(
                                    tasks?.serverOs[draftEnvironment] ?? "linux",
                                  ),
                                }),
                              ],
                              m(msg("optional")),
                            ),
                            h.p
                              .class("text-xs text-muted-foreground")
                              .children(
                                m(
                                  msg(
                                    "Runs before each scheduled run. The agent starts only if it exits 0.",
                                  ),
                                ),
                              ),
                          )
                        : null,
                      switchRow(
                        m(msg("Enabled")),
                        m(msg("Disabled tasks stay saved but do not run.")),
                        draft.enabled,
                        ScheduledTasksSettingsMessage.ToggledDraftEnabled(),
                      ),
                      model.draftError
                        ? Alert(h, { variant: "error" }).children(model.draftError)
                        : null,
                    ),
                ),
                Dialog.Footer(h).children(
                  Button(h, {
                    variant: "outline",
                    size: "sm",
                    disabled: model.saving,
                    onPress: ScheduledTasksSettingsMessage.PressedCancelEditor(),
                  }).children(m(msg("Cancel"))),
                  Button(h, {
                    size: "sm",
                    disabled: model.saving || missing || automaticBaseRefLoading,
                    onPress: ScheduledTasksSettingsMessage.PressedSaveTask(),
                  }).children(draft.editingId ? m(msg("Save task")) : m(msg("Create task"))),
                ),
              ],
            }),
        });
      };

      const deliveries = model.deliveries;
      const deliveriesTask = deliveries
        ? tasks?.tasks.find((task) => task.id === deliveries.taskId)
        : undefined;
      const deliveryBlock = (title: string, body: string) =>
        h.div
          .class("space-y-1")
          .children(
            Label(h).children(title),
            h.pre
              .class(
                "max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap break-all",
              )
              .children(body),
          );

      const deliveriesBody = (current: NonNullable<typeof deliveries>) => {
        const detail = current.selected;
        if (current.selectedId !== null && detail === null) {
          return h.p
            .attr("role", "status")
            .class("text-sm text-muted-foreground")
            .children(m(msg("Loading delivery…")));
        }
        if (detail !== null) {
          return h.div.class("space-y-4").children(
            h.div
              .class("flex flex-wrap items-center gap-2 text-sm")
              .children(
                Badge(h, { variant: webhookDeliveryVariant(detail) }).children(
                  webhookDeliveryLabel(detail, m),
                ),
                h.span.children(
                  `${detail.method} · ${formatScheduledRelative(detail.receivedAt, nowMs, m)}`,
                ),
                detail.signatureVerified
                  ? h.span.class("text-muted-foreground").children(m(msg("Signature verified")))
                  : null,
              ),
            detail.error
              ? h.p
                  .class(
                    detail.outcome === "filtered"
                      ? "text-sm text-muted-foreground"
                      : "text-sm text-destructive",
                  )
                  .children(detail.error)
              : null,
            deliveryBlock(
              detail.pendingWindow ? m(msg("Scheduled run")) : m(msg("Prompt sent to the agent")),
              detail.renderedPrompt ??
                (detail.pendingWindow
                  ? m(msg("Run scheduled when the window closes; no run started yet."))
                  : m(msg("No run was started for this request."))),
            ),
            detail.missingFields.length > 0
              ? h.p
                  .class("text-sm text-muted-foreground")
                  .children(
                    m(msg`Empty placeholders: ${{ fields: detail.missingFields.join(", ") }}`),
                  )
              : null,
            deliveryBlock(
              m(msg("Headers")),
              Object.entries(detail.headers)
                .map(([name, value]) => `${name}: ${value}`)
                .join("\n"),
            ),
            detail.query ? deliveryBlock(m(msg("Query")), detail.query) : null,
            deliveryBlock(
              detail.bodyTruncated ? m(msg("Body (truncated)")) : m(msg("Body")),
              detail.body || m(msg("(empty)")),
            ),
          );
        }
        if (current.rows === null) {
          return h.p
            .attr("role", "status")
            .class("text-sm text-muted-foreground")
            .children(m(msg("Loading deliveries…")));
        }
        if (current.rows.length === 0) {
          return h.p.class("text-sm text-muted-foreground").children(m(msg("No requests yet.")));
        }
        return h.ul.class("divide-y divide-border").children(
          current.rows.map((delivery) =>
            h.li.key(delivery.id).children(
              h.button
                .attr("type", "button")
                .class(
                  "flex w-full cursor-pointer flex-wrap items-center gap-2 py-2 text-left text-sm hover:bg-accent/40",
                )
                .on("click", () =>
                  ScheduledTasksSettingsMessage.PressedShowDelivery({ deliveryId: delivery.id }),
                )
                .children(
                  Badge(h, { variant: webhookDeliveryVariant(delivery) }).children(
                    webhookDeliveryLabel(delivery, m),
                  ),
                  h.span.children(delivery.method),
                  h.span
                    .class("text-muted-foreground")
                    .children(formatScheduledRelative(delivery.receivedAt, nowMs, m)),
                  delivery.outcome === "filtered" && delivery.error
                    ? h.span.class("text-muted-foreground").children(delivery.error)
                    : null,
                ),
            ),
          ),
        );
      };

      const deliveriesDialog = (current: NonNullable<typeof deliveries>) =>
        Dialog.Root(h, {
          key: "scheduled-task-deliveries",
          props: { open: true },
          onEmit: Dialog.events(h, {
            onClose: () => ScheduledTasksSettingsMessage.PressedCloseDeliveries(),
          }),
          view: (dialog) =>
            Dialog.Content(h, dialog, {
              size: "lg",
              resolve: m,
              children: [
                Dialog.Header(h).children(
                  Dialog.Title(h, dialog).children(
                    m(
                      msg`Deliveries · ${{ title: isolateDirection(deliveriesTask?.title ?? "") }}`,
                    ),
                  ),
                  Dialog.Description(h, dialog).children(
                    m(msg("Recent requests to this task's webhook URL.")),
                  ),
                ),
                Dialog.Panel(h).children(deliveriesBody(current)),
                Dialog.Footer(h).children(
                  current.selectedId !== null
                    ? Button(h, {
                        variant: "outline",
                        size: "sm",
                        onPress: ScheduledTasksSettingsMessage.PressedBackToDeliveries(),
                      }).children(m(msg("Back")))
                    : Button(h, {
                        variant: "outline",
                        size: "sm",
                        disabled: current.rows === null,
                        onPress: ScheduledTasksSettingsMessage.PressedRefreshDeliveries({
                          id: current.taskId,
                        }),
                      }).children(m(msg("Refresh"))),
                  Button(h, {
                    size: "sm",
                    onPress: ScheduledTasksSettingsMessage.PressedCloseDeliveries(),
                  }).children(m(msg("Done"))),
                ),
              ],
            }),
        });

      const skeletonRows = h.div
        .attr("role", "status")
        .attr("aria-label", m(msg("Loading scheduled tasks…")))
        .class("divide-y divide-border/50")
        .children(
          [0, 1].map((row) =>
            h.div
              .key(String(row))
              .attr("aria-hidden", "true")
              .class("flex items-center justify-between gap-3 px-3 py-3 sm:px-4")
              .children(
                h.div
                  .class("min-w-0 flex-1 space-y-2")
                  .children(
                    Skeleton(h, { shape: "pill" }).class("h-4 w-40"),
                    Skeleton(h, { shape: "pill" }).class("h-3 w-full max-w-sm"),
                    Skeleton(h, { shape: "pill" }).class("h-3 w-48"),
                  ),
                h.div
                  .class("flex shrink-0 items-center gap-2")
                  .children(
                    Skeleton(h, { shape: "pill" }).class("h-5 w-9"),
                    Skeleton(h).class("size-7"),
                  ),
              ),
          ),
        );

      return Settings.Page(h).children(
        model.error ? Alert(h, { variant: "error" }).children(model.error) : null,
        model.draft ? editor(model.draft) : null,
        deliveries ? deliveriesDialog(deliveries) : null,
        Settings.Section(h, {
          title: m(msg("Scheduled tasks")),
          id: "scheduled-tasks",
          headerAction: Button(h, {
            variant: "ghost-muted",
            size: "xs",
            disabled: projects.length === 0,
            onPress: ScheduledTasksSettingsMessage.PressedNewTask(),
          }).children(Icons.plus(h, 12), m(msg("New task"))),
          children:
            tasks === null
              ? model.error
                ? [Settings.Row(h, { title: m(msg("Could not load scheduled tasks")) })]
                : [skeletonRows]
              : tasks.tasks.length === 0
                ? [
                    PageEmptyState(h, {
                      padded: true,
                      icon: LucideIcon(h, CalendarClock, { size: 18 }),
                      title: m(msg("No scheduled tasks yet")),
                      description: m(
                        msg(
                          "A task runs a prompt on a schedule, in a project checkout or a new worktree, and shows up in the sidebar as a thread when it runs.",
                        ),
                      ),
                    }),
                  ]
                : tasks.tasks.map(taskRow),
        }),
        tasks !== null && tasks.tasks.length === 0 && projects.length > 0
          ? PageEmptyTiles(
              h,
              SCHEDULED_TASK_TEMPLATES.map((template, index) =>
                h.div
                  .key(template.id)
                  .attr("data-task-template", String(index))
                  .class("contents")
                  .children(
                    PageEmptyTile(h, {
                      icon: LucideIcon(h, TASK_TEMPLATE_ICONS[template.id], { size: 14 }),
                      title: m(template.title),
                      description: m(template.description),
                      aside: Badge(h, { variant: "secondary" }).children(m(template.badge)),
                      action: Button(h, {
                        size: "xs",
                        variant: "ghost",
                        onPress: ScheduledTasksSettingsMessage.PressedUseTemplate({ index }),
                      }).children(m(msg("Use template")), LucideIcon(h, ArrowRight, { size: 14 })),
                    }),
                  ),
              ),
              { title: m(msg("Start from an example")), wide: true },
            )
          : null,
        tasks !== null && tasks.tasks.length === 0
          ? PageEmptyTiles(
              h,
              [
                PageEmptyTile(h, {
                  icon: LucideIcon(h, AlarmClock, { size: 14 }),
                  title: m(msg("On schedule")),
                  description: m(
                    msg("The task starts at its time as long as the environment is running."),
                  ),
                }),
                PageEmptyTile(h, {
                  icon: LucideIcon(h, GitBranch, { size: 14 }),
                  title: m(msg("In its workspace")),
                  description: m(
                    msg("A project checkout or a fresh worktree, with the model you chose."),
                  ),
                }),
                PageEmptyTile(h, {
                  icon: LucideIcon(h, MessageSquare, { size: 14 }),
                  title: m(msg("As a thread")),
                  description: m(msg("It lands in the sidebar as a thread, like any other run.")),
                }),
              ],
              { title: m(msg("How a run works")), wide: true },
            )
          : null,
        ConfirmDialog.Root(h, {
          m,
          state: model.confirming,
          onConfirm: ScheduledTasksSettingsMessage.PressedConfirmDeleteTask(),
          onCancel: ScheduledTasksSettingsMessage.CancelledDeleteTask(),
        }),
      );
    },
  })
  .pipe(
    Component.provide(SaveScheduledTask.layer),
    Component.provide(RunTaskAction.layer),
    Component.provide(FetchWebhookDeliveries.layer),
    Component.provide(FetchWebhookDelivery.layer),
    Component.provide(SearchDestinationThreads.layer),
    Component.provide(LiveShells.layer),
    Component.provide(ListBranches.layer),
    Component.provide(FetchProviderModels.layer),
    Component.provide(ReadTaskDeepLink.layer),
    Component.provide(DropTaskDeepLink.layer),
  );

/** apps/web's `<bdi dir>` for a title placed inside a translated sentence. */
const isolateDirection = (text: string) =>
  `${textDirectionIsolate(text)}${text}${POP_DIRECTIONAL_ISOLATE}`;
