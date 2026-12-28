import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { isServerConfigPending } from "@t3tools/client-runtime/state/shared-settings";
import { scheduledTaskDestinationRows } from "@t3tools/client-runtime/scheduled-task-destination";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  CalendarClockIcon,
  ChevronDownIcon,
  Clock3Icon,
  CopyIcon,
  FlaskConicalIcon,
  FolderIcon,
  GitBranchIcon,
  InboxIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PackageIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RepeatIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  type EnvironmentId,
  type ProjectId,
  type ScheduledTaskId,
  type ThreadId,
  trimAsciiWhitespace,
} from "@t3tools/contracts/baseSchemas";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ScheduledTask,
  type ScheduledTaskThreadMode,
  type ScheduledTaskSendMode,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskWebhookDeliverySummary,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_WEBHOOK_FILTERS,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  reportedScheduledRunStatus,
  scheduledTaskThreadMode,
} from "@t3tools/contracts/scheduledTask";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseWebhookFilterDrafts,
  removeWebhookFilterDraft,
  WEBHOOK_FILTER_OPS,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
  cannotInheritWebhookSettings,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { nextLocalHour } from "@t3tools/client-runtime/scheduled-task-time-zone";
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
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  getMessages,
  msg,
  T,
  useGT,
  useLocale,
  useMessages,
  Var,
  plural,
  part,
  type Msg,
} from "gt-react";

import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { usePrimaryCloudLinkState } from "../../cloud/cloudLinkState";
import { requestConfirmDialog } from "../../confirmDialog";
import { webhookAddress } from "@t3tools/client-runtime/webhook-address";
import { Link, useNavigate } from "@tanstack/react-router";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowMinute } from "../../hooks/useNowMinute";
import { ScheduledRelativeLabel } from "./ScheduledRelativeLabel";
import {
  useEnvironment,
  useEnvironmentHttpBaseUrl,
  type EnvironmentPresentation,
} from "../../state/environments";
import {
  useDestinationThreadShells,
  useProjects,
  useQuietThreadShellSelector,
  useThreadModelSelection,
} from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { useLinkedThreadOpen } from "../../state/linkedThreadView";
import { useThreadTitle } from "../../state/threadTitles";
import { threadReferenceRef } from "@t3tools/client-runtime/thread-origin";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { usePaginatedBranches, useThreadSearch } from "../../state/queries";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { threadFamilies } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorktreeBaseBranchPicker } from "../WorktreeBaseBranchPicker";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SettingsListIntro } from "./SettingsListIntro";
import { SettingsItem } from "./SettingsItem";
import { ConnectionStatusDot, connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { resolvePastedPath } from "@t3tools/shared/path";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ManagedNotice } from "../ManagedPolicy";
import { readEnvironmentScope } from "~/state/session";
import { useSettingsScope } from "./SettingsScopeContext";
import { EnvironmentRow, useEnvironmentTransportLabel } from "./EnvironmentRow";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsInset } from "./SettingsInset";
import { settingsScopeEnvironmentLabel, settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import {
  WEBHOOK_SIGNATURE_DEFAULTS,
  changeDraftProject,
  scheduleDraftErrors,
  toDateTimeLocalValue,
  webhookDeliveryLabel,
  defaultScheduledTaskProjectId,
  matchesScheduledTaskScope,
  scheduleFromDraft,
  type IntervalUnit,
  joinInterval,
  nextFixedRunAt,
  scheduleLabel,
  splitInterval,
  weekdayShortLabel,
  rebaseTaskDraft,
  taskToDraft,
  unbindDraftFromThread,
  type DraftState,
  type ScheduleMode,
  type WorkspaceMode,
} from "./scheduledTasksSettings.logic";
import { cn } from "../../lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Label } from "../ui/label";
import { SelectButton } from "../ui/select";
import {
  Menu,
  MenuCheckboxItem,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuSeparator,
} from "../ui/menu";
import { ToggleGroup, Toggle } from "../ui/toggle-group";
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription, EmptyMedia } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { createModelSelection } from "@t3tools/shared/model";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const WORKSPACE_MODE_LABELS: Record<WorkspaceMode, string> = {
  worktree: msg("Create a new worktree"),
  root: msg("Use the project checkout"),
  existing_worktree: msg("Use a specific checkout"),
};

const SCOPE_SUMMARY_TEMPLATES: Record<string, (values: { environments: string }) => string | Msg> =
  {
    "Not connected:": ({ environments }: { environments: string }) =>
      msg`Not connected: ${{ environments }}`,
    "Loading scheduled tasks on": ({ environments }: { environments: string }) =>
      msg`Loading scheduled tasks on ${{ environments }}`,
    "Could not load scheduled tasks:": ({ environments }: { environments: string }) =>
      msg`Could not load scheduled tasks: ${{ environments }}`,
    "No tasks on": ({ environments }: { environments: string }) =>
      msg`No tasks on ${{ environments }}`,
  };

const EMPTY_DRAFT: DraftState = {
  editingId: null,
  title: "",
  prompt: "",
  enabled: true,
  scheduleMode: "fixed",
  intervalMinutes: "15",
  timeOfDay: "09:00",
  runAt: "",
  savedRunAt: "",
  weekdays: new Set([1, 2, 3, 4, 5]),
  projectId: "",
  threadId: "",
  threadMode: "new_thread",
  sendMode: "queue",
  workspaceMode: "worktree",
  baseRef: "",
  startFromOrigin: true,
  existingWorktreePath: "",
  modelSelection: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  gateScript: "",
  signatureEnabled: false,
  ...WEBHOOK_SIGNATURE_DEFAULTS,
  signatureSecret: "",
  maxDeliveryAgeMinutes: "",
  replayKey: "",
  coalesceKey: "",
  coalesceWindowSeconds: "",
  filters: [],
  savedFilters: [],
};

const TASK_TEMPLATE_ICONS: Record<ScheduledTaskTemplate["id"], ReactNode> = {
  "dependency-check": <PackageIcon />,
  "triage-issues": <InboxIcon />,
  "flaky-tests": <FlaskConicalIcon />,
};

function templateDraft(template: ScheduledTaskTemplate): Partial<DraftState> {
  return template.schedule.type === "interval"
    ? { scheduleMode: "interval", intervalMinutes: String(template.schedule.everyMs / 60_000) }
    : {
        scheduleMode: "fixed",
        timeOfDay: template.schedule.timeOfDay,
        weekdays: new Set(template.schedule.weekdays ?? []),
      };
}

function WebhookFiltersField({
  filters,
  onChange,
}: {
  filters: ReadonlyArray<WebhookFilterDraft>;
  onChange: (filters: ReadonlyArray<WebhookFilterDraft>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const update = (index: number, patch: Partial<WebhookFilterDraft>) =>
    onChange(filters.map((filter, at) => (at === index ? { ...filter, ...patch } : filter)));
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <Label>
            <T>Filters</T>
          </Label>
          <p className="text-sm text-muted-foreground">
            <T>
              Run only when every filter matches. Other requests are logged as filtered. Separate
              “is one of” values with commas; a value can't contain a comma.
            </T>
          </p>
        </div>
        <Button
          className="shrink-0"
          variant="outline"
          size="sm"
          disabled={filters.length >= MAX_WEBHOOK_FILTERS}
          onClick={() => onChange([...filters, emptyWebhookFilterDraft()])}
        >
          <PlusIcon />
          <T>Add filter</T>
        </Button>
      </div>
      {filters.map((filter, index) => (
        // Always stacked: the dialog stays narrow on wide windows, so a single line
        // would cut off typical paths and values. The grid wrappers size each control
        // without restyling it; a grid item stretches to its minmax(0, 1fr) track.
        <div key={filter.id} className="space-y-2 pt-1">
          <div className="flex items-center gap-2">
            <div className="grid min-w-0 flex-1 grid-cols-1">
              <Input
                dir="ltr"
                aria-label={gt`Filter ${{ number: index + 1 }} path`}
                placeholder="body.action"
                value={filter.path}
                onChange={(event) => update(index, { path: event.target.value })}
              />
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Remove filter ${{ number: index + 1 }}`}
              onClick={() => onChange(removeWebhookFilterDraft(filters, filter.id))}
            >
              <Trash2Icon />
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Select
              value={filter.op}
              onValueChange={(op) => {
                const known = WEBHOOK_FILTER_OPS.find((option) => option.op === op);
                if (known) update(index, { op: known.op });
              }}
            >
              <div className="grid w-44 shrink-0 grid-cols-1">
                <SelectTrigger size="sm" aria-label={gt`Filter ${{ number: index + 1 }} test`}>
                  <SelectValue>
                    {messages(WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label)}
                  </SelectValue>
                </SelectTrigger>
              </div>
              <SelectPopup>
                {WEBHOOK_FILTER_OPS.map((option) => (
                  <SelectItem key={option.op} value={option.op}>
                    {messages(option.label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {filter.op === "exists" ? null : (
              <div className="grid min-w-0 flex-1 grid-cols-1">
                <Input
                  aria-label={gt`Filter ${{ number: index + 1 }} value`}
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- webhook action values, matched literally
                  placeholder={filter.op === "in" ? "opened, reopened" : "opened"}
                  value={filter.value}
                  onChange={(event) => update(index, { value: event.target.value })}
                />
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label className="flex items-baseline justify-between" htmlFor={htmlFor}>
        <span>{label}</span>
        {hint ? (
          <span className="font-normal text-2xs text-muted-foreground/80">{hint}</span>
        ) : null}
      </Label>
      {children}
    </div>
  );
}

/** Names a field inside the task composer, and says what is missing beside it. */
function ComposerFieldLabel({
  htmlFor,
  problem,
  className,
  children,
}: {
  readonly htmlFor: string;
  readonly problem: string | null;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={cn("flex items-baseline justify-between gap-2 px-3 pt-2.5 text-xs", className)}>
      <label htmlFor={htmlFor} className="text-muted-foreground">
        {children}
      </label>
      {problem ? (
        <span id={`${htmlFor}-problem`} role="alert" className="text-destructive">
          {problem}
        </span>
      ) : null}
    </div>
  );
}

/** One line of the schedule card: what it sets on the left, the control on the right. */
function ScheduleRow({
  label,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly htmlFor: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 py-2">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}

function IntervalField({
  minutes,
  onChange,
}: {
  readonly minutes: string;
  readonly onChange: (minutes: string) => void;
}) {
  const gt = useGT();
  // Kept as typed: 90 minutes stays 90 minutes, and 60 doesn't turn into an hour mid-edit.
  const [draft, setDraft] = useState(() => splitInterval(minutes));
  const change = (next: typeof draft) => {
    setDraft(next);
    onChange(joinInterval(next.amount, next.unit));
  };
  const units: Record<IntervalUnit, string> = {
    minutes: gt`minutes`,
    hours: gt`hours`,
    days: gt`days`,
  };
  return (
    <div className="flex items-center gap-2">
      <Input
        type="number"
        id="scheduled-task-interval"
        nativeInput
        min={draft.unit === "minutes" ? 1 : undefined}
        step="any"
        size="sm"
        className="w-20"
        value={draft.amount}
        onChange={(event) => change({ ...draft, amount: event.target.value })}
      />
      <Select
        value={draft.unit}
        onValueChange={(unit) => change({ ...draft, unit: unit as IntervalUnit })}
      >
        <SelectTrigger size="sm" className="w-28" aria-label={gt`Unit`}>
          <SelectValue>{units[draft.unit]}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end">
          {(["minutes", "hours", "days"] as const).map((unit) => (
            <SelectItem key={unit} value={unit}>
              {units[unit]}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function deliveryOutcomeVariant(outcome: string) {
  if (outcome === "accepted") return "success";
  if (
    outcome === "duplicate" ||
    outcome === "coalesced" ||
    outcome === "disabled" ||
    outcome === "rate_limited" ||
    outcome === "expired"
  ) {
    return "warning";
  }
  if (outcome === "dispatch_failed" || outcome === "rejected_signature") return "error";
  return "outline";
}

const RUN_STATUS_LABELS: Record<ScheduledTask["lastRunStatus"], string | Msg> = {
  never: msg("Never run"),
  running: msg({ context: "scheduled task run status" })`Running`,
  succeeded: msg("Succeeded"),
  failed: msg({ context: "scheduled task run status" })`Failed`,
};

function statusVariant(status: ScheduledTask["lastRunStatus"]) {
  if (status === "failed") return "error";
  if (status === "succeeded") return "success";
  if (status === "running") return "info";
  return "outline";
}

export function ScheduledTasksSettings(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const setting = useSearchableSetting();
  const section = setting("scheduled-tasks");
  const gt = useGT();
  const { scope, environments, connectedEnvironments, environment } = useSettingsScope();
  const [editor, setEditor] = useState<{
    environmentId: EnvironmentId;
    task: ScheduledTask | null;
    finalFocus?: () => boolean;
    template?: Partial<DraftState>;
  } | null>(null);
  const openForEdit = (environmentId: EnvironmentId, task: ScheduledTask) => {
    setEditor({ environmentId, task });
  };
  const defaultEnvironment = environment ?? connectedEnvironments[0];
  const linkedEnvironmentId = target.environmentId ?? defaultEnvironment?.environmentId;
  const linkedEnvironmentConnected = environments.some(
    (entry) =>
      entry.environmentId === linkedEnvironmentId &&
      entry.connection.phase === "connected" &&
      entry.serverConfig !== null,
  );
  const linkedTasksQuery = useEnvironmentQuery(
    target.taskId !== undefined && linkedEnvironmentId !== undefined && linkedEnvironmentConnected
      ? serverEnvironment.scheduledTasksLive({ environmentId: linkedEnvironmentId, input: {} })
      : null,
  );
  const linkedTask = linkedTasksQuery.data?.tasks.find(
    (task) =>
      task.id === target.taskId &&
      linkedEnvironmentId !== undefined &&
      matchesScheduledTaskScope(scope, linkedEnvironmentId, task.projectId),
  );
  // A `taskId` link opens its editor once, the first time the task loads. The editor then owns
  // the session until close, so a disconnect that disables the query cannot drop unsaved edits.
  // An editor the user already opened wins: a late-loading link must not replace its draft.
  const [openedLinkTaskId, setOpenedLinkTaskId] = useState<ScheduledTaskId | undefined>();
  if (target.taskId === undefined && openedLinkTaskId !== undefined) {
    setOpenedLinkTaskId(undefined);
  }
  if (linkedTask && linkedEnvironmentId !== undefined && openedLinkTaskId !== target.taskId) {
    setOpenedLinkTaskId(target.taskId);
    if (editor === null) {
      const actionsId = taskActionsId(linkedEnvironmentId, linkedTask.id);
      setEditor({
        environmentId: linkedEnvironmentId,
        task: linkedTask,
        finalFocus: () => {
          // Removing taskId remounts Settings, including on Back. Focus the replacement row
          // after React commits so it scrolls into view.
          queueMicrotask(() => {
            const actions = document.getElementById(actionsId);
            if (actions && !actions.matches(":disabled")) actions.focus();
            else document.getElementById(section.id)?.focus();
          });
          return false;
        },
      });
    }
  }
  const navigate = useNavigate({ from: "/settings/scheduled-tasks" });
  const closeEditor = async () => {
    if (target.taskId !== undefined) {
      await navigate({
        to: "/settings/scheduled-tasks",
        search: ({ taskId: _closed, ...rest }) => rest,
        replace: true,
      });
    }
    setEditor(null);
  };
  const createPermissions = useAtomValue(
    scheduledTaskCreatePermissionsAtom(
      environmentIdsKey(connectedEnvironments.map((entry) => entry.environmentId)),
    ),
  );
  const permittedEnvironments = connectedEnvironments.filter(
    (_entry, index) => createPermissions[index],
  );
  const creationEnvironment =
    permittedEnvironments.find(
      (entry) => entry.environmentId === defaultEnvironment?.environmentId,
    ) ?? permittedEnvironments[0];
  const openCreationTemplate = creationEnvironment
    ? (template: Partial<DraftState>) =>
        setEditor({ environmentId: creationEnvironment.environmentId, task: null, template })
    : undefined;
  return (
    <SettingsPageContainer
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={!creationEnvironment}
          onClick={() =>
            creationEnvironment &&
            setEditor({ environmentId: creationEnvironment.environmentId, task: null })
          }
        >
          <PlusIcon />
          <T>New task</T>
        </Button>
      }
    >
      <SettingsSection {...section} hideTitle variant="plain">
        {scope.kind === "unavailable" ? (
          <SettingsSection title={gt`Unavailable selection`}>
            <SettingsRow title={scope.message} />
          </SettingsSection>
        ) : environments.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Clock3Icon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No environments available</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Connect an environment to manage scheduled tasks.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : environments.length > 1 ? (
          <div className="space-y-8">
            <ScheduledTaskEnvironmentList
              environmentId={linkedEnvironmentId}
              taskId={target.taskId}
              onEdit={openForEdit}
              onUseTemplate={openCreationTemplate}
            />
          </div>
        ) : (
          <div className="space-y-8">
            {environments.map((entry) => (
              <ScheduledTaskEnvironmentSection
                key={entry.environmentId}
                environment={entry}
                taskId={linkedEnvironmentId === entry.environmentId ? target.taskId : undefined}
                onEdit={openForEdit}
                onUseTemplate={openCreationTemplate}
              />
            ))}
          </div>
        )}
      </SettingsSection>
      {editor ? (
        <ScheduledTaskEditorDialog
          key={`${editor.environmentId}:${editor.task?.id ?? "new"}`}
          initialEnvironmentId={editor.environmentId}
          finalFocus={editor.finalFocus}
          task={editor.task}
          template={editor.template}
          onClose={closeEditor}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

const scheduledTaskCreatePermissionsAtom = environmentAtomList(
  "web-scheduled-task-create-permissions",
  serverEnvironment.upsertScheduledTask.permissionAtom,
);

const scheduledTasksListAtom = environmentAtomList("web-scheduled-tasks-list", (environmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

function ScheduledTaskEnvironmentList({
  environmentId,
  taskId,
  onEdit,
  onUseTemplate,
}: {
  readonly environmentId: EnvironmentId | undefined;
  readonly taskId: ScheduledTaskId | undefined;
  readonly onEdit: (environmentId: EnvironmentId, task: ScheduledTask) => void;
  readonly onUseTemplate: ((template: Partial<DraftState>) => void) | undefined;
}) {
  const messages = useMessages();
  const gt = useGT();
  const { scope, environments } = useSettingsScope();
  const connectedIds = environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig !== null
      ? [environment.environmentId]
      : [],
  );
  const queries = useAtomValue(scheduledTasksListAtom(environmentIdsKey(connectedIds)));
  const states = environments.map((environment) => {
    const index = connectedIds.indexOf(environment.environmentId);
    const query = index < 0 ? null : queries[index]!;
    const data = query === null ? null : AsyncResult.getOrElse(query, () => null);
    return {
      environment,
      connected: index >= 0,
      pending: isServerConfigPending(environment),
      timeZone: data?.timeZone,
      hasAnyTask: (data?.tasks.length ?? 0) > 0,
      tasks: data?.tasks.filter((task) =>
        matchesScheduledTaskScope(scope, environment.environmentId, task.projectId),
      ),
      error: query?._tag === "Failure" ? formatEnvironmentQueryError(query.cause, messages) : null,
    };
  });
  const linkedState = states.find((state) => state.environment.environmentId === environmentId);
  const linkedTask = linkedState?.tasks?.find((task) => task.id === taskId);

  const loaded = states.filter((state) => state.connected && state.error === null && state.tasks);
  const populated = loaded.filter((state) => state.tasks && state.tasks.length > 0);
  const loading = states.some(
    (state) => (state.connected || state.pending) && state.error === null && !state.tasks,
  );
  // Until one machine has tasks to show, rows stand in for the list instead of a status line.
  const placeholder = loading && populated.length === 0;
  const summaries: Record<string, string[]> = {
    "Not connected:": [],
    "Loading scheduled tasks on": [],
    "Could not load scheduled tasks:": [],
    "No tasks on": [],
  };
  for (const { environment, connected, pending, tasks, error } of states) {
    const label = settingsScopeEnvironmentLabel(environment, environments);
    if (!connected && !pending) {
      summaries["Not connected:"]!.push(
        `${label} (${connectionStatusTitle(environment.connection, messages)})`,
      );
    } else if (error !== null) {
      summaries["Could not load scheduled tasks:"]!.push(`${label}: ${error}`);
    } else if (!tasks) {
      if (!placeholder) summaries["Loading scheduled tasks on"]!.push(label);
    } else if (tasks.length === 0 && populated.length > 0) {
      summaries["No tasks on"]!.push(label);
    }
  }

  const empty = populated.length === 0 && loaded.length > 0 && !loading;
  const hiddenBySelection = loaded.some((state) => state.hasAnyTask);
  return (
    <>
      <SettingsGroup>
        {populated.map(({ environment, tasks, timeZone }) => {
          const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
          return (
            <div key={environment.environmentId} className="divide-y divide-border/50">
              <EnvironmentRow
                className="px-0 sm:px-0"
                kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                label={primary}
                subtitle={
                  <ScheduledTaskEnvironmentSubtitle
                    environment={environment}
                    secondary={secondary}
                  />
                }
              >
                <ConnectionStatusDot
                  dotClassName={connectionPhaseDotClassName(environment.connection.phase)}
                  tooltipText={connectionStatusTitle(environment.connection, messages)}
                />
                <span className="text-xs text-muted-foreground">
                  {connectionStatusTitle(environment.connection, messages)}
                </span>
              </EnvironmentRow>
              {tasks?.map((task) => (
                <ScheduledTaskRow
                  key={task.id}
                  environmentId={environment.environmentId}
                  task={task}
                  timeZone={timeZone}
                  onEdit={() => onEdit(environment.environmentId, task)}
                />
              ))}
            </div>
          );
        })}
        {taskId && linkedState?.tasks && linkedState.error === null && !linkedTask ? (
          <SettingsRow
            title={gt`Task unavailable`}
            description={gt`This task was deleted or belongs to a different project. Check your project filter.`}
            role="status"
          />
        ) : null}
        {placeholder ? <ScheduledTaskRowsSkeleton /> : null}
        {empty ? (
          <SettingsRow
            title={gt`No scheduled tasks`}
            description={gt`No tasks match this environment and project selection.`}
          />
        ) : null}
        {Object.entries(summaries).map(([label, entries]) => {
          if (entries.length === 0) return null;
          const summary = messages(
            SCOPE_SUMMARY_TEMPLATES[label]?.({ environments: entries.join(", ") }) ?? label,
          );
          return (
            <SharedTooltipTrigger
              key={label}
              render={
                <p
                  className="truncate px-3 py-2.5 text-xs text-muted-foreground sm:px-4"
                  role="status"
                />
              }
              label={summary}
            >
              {summary}
            </SharedTooltipTrigger>
          );
        })}
      </SettingsGroup>
      {empty && !hiddenBySelection && onUseTemplate ? (
        <ScheduledTaskTemplates onUseTemplate={onUseTemplate} />
      ) : null}
    </>
  );
}

function ScheduledTaskEnvironmentSubtitle({
  environment,
  secondary,
}: {
  readonly environment: EnvironmentPresentation;
  readonly secondary: string;
}) {
  const transport = useEnvironmentTransportLabel(environment);
  return (
    <>
      {secondary && secondary !== transport ? (
        <span className="block truncate">{secondary}</span>
      ) : null}
      <span className="block truncate">{transport}</span>
    </>
  );
}

function ScheduledTaskEnvironmentSection({
  environment,
  taskId,
  onEdit,
  onUseTemplate,
}: {
  readonly environment: EnvironmentPresentation;
  readonly taskId?: ScheduledTaskId | undefined;
  readonly onEdit: (environmentId: EnvironmentId, task: ScheduledTask) => void;
  readonly onUseTemplate: ((template: Partial<DraftState>) => void) | undefined;
}) {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const connected =
    environment.connection.phase === "connected" && environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected
      ? serverEnvironment.scheduledTasksLive({
          environmentId: environment.environmentId,
          input: {},
        })
      : null,
    useMessages(),
  );
  const tasks = tasksQuery.data?.tasks.filter((task) =>
    matchesScheduledTaskScope(scope, environment.environmentId, task.projectId),
  );
  const hasAnyTask = (tasksQuery.data?.tasks.length ?? 0) > 0;
  const linkedTask = tasks?.find((task) => task.id === taskId);
  if (connected && !tasksQuery.error && tasks && !hasAnyTask && !taskId) {
    return (
      <>
        <SettingsListIntro
          icon={<CalendarClockIcon />}
          title={gt`Schedule a task`}
          description={gt`Run a prompt on a schedule or trigger it with a webhook.`}
        />
        {onUseTemplate ? <ScheduledTaskTemplates onUseTemplate={onUseTemplate} /> : null}
      </>
    );
  }
  return (
    <>
      <SettingsSection
        title={environment.label}
        hideTitle
        icon={
          <EnvironmentMachineIcon
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            className="size-3.5"
          />
        }
      >
        {isServerConfigPending(environment) ? (
          <ScheduledTaskRowsSkeleton />
        ) : !connected ? (
          <SettingsRow
            title={gt`Environment disconnected`}
            description={gt`Reconnect ${{ label: environment.label }} to view its scheduled tasks.`}
          />
        ) : tasksQuery.error ? (
          <SettingsRow title={gt`Could not load scheduled tasks`} description={tasksQuery.error} />
        ) : !tasks ? (
          <ScheduledTaskRowsSkeleton />
        ) : (
          <>
            {taskId && !linkedTask ? (
              <SettingsRow
                title={gt`Task unavailable`}
                description={gt`This task was deleted or belongs to a different project. Check your project filter.`}
                role="status"
              />
            ) : null}
            {tasks.length === 0 && hasAnyTask ? (
              <SettingsRow
                title={gt`No scheduled tasks`}
                description={gt`No tasks match this environment and project selection.`}
              />
            ) : (
              tasks.map((task) => (
                <ScheduledTaskRow
                  key={task.id}
                  environmentId={environment.environmentId}
                  task={task}
                  timeZone={tasksQuery.data?.timeZone}
                  onEdit={() => onEdit(environment.environmentId, task)}
                />
              ))
            )}
          </>
        )}
      </SettingsSection>
      {connected && !tasksQuery.error && tasks?.length === 0 && !hasAnyTask && onUseTemplate ? (
        <ScheduledTaskTemplates onUseTemplate={onUseTemplate} />
      ) : null}
    </>
  );
}

function ScheduledTaskTemplates({
  onUseTemplate,
}: {
  readonly onUseTemplate: (template: Partial<DraftState>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <SettingsSection title={gt`Start from an example`}>
      {SCHEDULED_TASK_TEMPLATES.map((template) => (
        <SettingsItem
          key={template.id}
          icon={TASK_TEMPLATE_ICONS[template.id]}
          name={messages(template.title)}
          detail={
            <span className="block truncate @max-lg/settings-page:whitespace-normal">
              {messages(template.description)}
              <span className="block tabular-nums @lg/settings-page:hidden">
                {messages(template.badge)}
              </span>
            </span>
          }
          actions={
            <span className="hidden text-xs tabular-nums text-muted-foreground @lg/settings-page:block">
              {messages(template.badge)}
            </span>
          }
          onOpen={() =>
            onUseTemplate({
              ...templateDraft(template),
              title: messages(template.title),
              prompt: template.description,
            })
          }
        />
      ))}
    </SettingsSection>
  );
}

const SKELETON_ROWS = [0, 1] as const;

function ScheduledTaskRowsSkeleton() {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Loading scheduled tasks…`}
      className="divide-y divide-border/50"
    >
      {SKELETON_ROWS.map((row) => (
        <div
          key={row}
          aria-hidden
          className="flex min-h-14 items-center justify-between gap-3 py-2.5"
        >
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton shape="pill" className="h-4 w-40" />
            <Skeleton shape="pill" className="h-3 w-48" />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Skeleton shape="pill" className="h-5 w-9" />
            <Skeleton className="size-7" />
          </div>
        </div>
      ))}
    </div>
  );
}

function taskActionsId(environmentId: EnvironmentId, taskId: ScheduledTaskId) {
  return `scheduled-task-actions-${environmentId}:${taskId}`;
}

function ScheduledTaskRow({
  environmentId,
  task,
  timeZone,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
  readonly onEdit: () => void;
}) {
  const messages = useMessages();
  const locale = useLocale();
  const gt = useGT();
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [busy, setBusy] = useState(false);
  const [deliveriesOpen, setDeliveriesOpen] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const runStatus = reportedScheduledRunStatus(task);
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
  });
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run now",
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });
  const act = async (action: "toggle" | "run" | "delete") => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (action === "delete") {
      const message = `${gt`Delete "${{ title: task.title }}"?`}\n${gt`This cannot be undone.`}`;
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      if (!confirmed) return;
    }
    setBusy(true);
    const result =
      action === "toggle"
        ? await toggle({ environmentId, input: { id: task.id, enabled: !task.enabled } })
        : action === "run"
          ? await run({ environmentId, input: { id: task.id } })
          : await remove({ environmentId, input: { id: task.id } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update scheduled task`,
          description: atomCommandFailureMessage(result, await getMessages()),
        }),
      );
    }
  };
  const RowIcon = isWebhook
    ? WebhookIcon
    : task.schedule.type === "interval"
      ? RepeatIcon
      : CalendarClockIcon;
  const boundThreadId =
    task.threadId !== null && scheduledTaskThreadMode(task) !== "new_thread" ? task.threadId : null;
  const createdFrom =
    task.createdFrom && task.createdFrom.threadId !== task.threadId ? task.createdFrom : null;
  return (
    <SettingsItem
      icon={<RowIcon />}
      name={task.title}
      openLabel={gt`Edit ${{ title: task.title }}`}
      onOpen={canOperate && !busy ? onEdit : undefined}
      muted={!task.enabled}
      badge={
        runStatus === "queued" ? (
          <Badge variant="outline">{gt({ context: "scheduled task run status" })`Queued`}</Badge>
        ) : runStatus === "running" || runStatus === "failed" ? (
          <Badge variant={statusVariant(runStatus)}>{messages(RUN_STATUS_LABELS[runStatus])}</Badge>
        ) : null
      }
      detail={
        <>
          {scheduleLabel(
            task.schedule,
            timestampFormat,
            timeZone,
            task.nextRunAt,
            messages,
            locale,
          )}
          ,{" "}
          {!task.enabled ? (
            gt`Paused`
          ) : isWebhook ? (
            gt`Listening`
          ) : task.nextRunAt ? (
            <T>
              Next run <ScheduledRelativeLabel value={task.nextRunAt} />
            </T>
          ) : (
            gt`Not scheduled`
          )}
        </>
      }
      problem={task.blockedByPolicy ?? task.lastRunError}
      actions={
        <div className="flex items-center gap-2">
          <Switch
            checked={task.enabled}
            disabled={busy || !canOperate}
            aria-label={gt`Enable ${{ title: task.title }}`}
            onCheckedChange={() => void act("toggle")}
          />
          <Menu>
            <MenuTrigger
              id={taskActionsId(environmentId, task.id)}
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy || !canOperate}
                  aria-label={gt`Actions for ${{ title: task.title }}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={onEdit}>
                <PencilIcon />
                <T>Edit</T>
              </MenuItem>
              {isWebhook ? (
                <MenuItem onClick={() => setDeliveriesOpen(true)}>
                  <InboxIcon />
                  <T>Deliveries</T>
                </MenuItem>
              ) : (
                <MenuItem onClick={() => void act("run")}>
                  <PlayIcon />
                  <T>Run now</T>
                </MenuItem>
              )}
              <MenuSeparator />
              <MenuItem onClick={() => void act("delete")}>
                <Trash2Icon />
                <T context="verb, delete the scheduled task">Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
          {deliveriesOpen ? (
            <WebhookDeliveriesDialog
              environmentId={environmentId}
              task={task}
              onClose={() => setDeliveriesOpen(false)}
            />
          ) : null}
        </div>
      }
    >
      {boundThreadId !== null || createdFrom ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {boundThreadId !== null ? (
            <ScheduledTaskThreadLink
              environmentId={environmentId}
              reference={{ threadId: boundThreadId }}
            />
          ) : null}
          {createdFrom ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <T>
                Scheduled by{" "}
                <Var>
                  <ScheduledTaskThreadLink environmentId={environmentId} reference={createdFrom} />
                </Var>
              </T>
            </span>
          ) : null}
        </div>
      ) : null}
    </SettingsItem>
  );
}

const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();

function ScheduledTaskThreadLink({
  environmentId,
  reference,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: OrchestrationV2ThreadReference;
}) {
  const gt = useGT();
  const ref = threadReferenceRef(reference, environmentId);
  const title = useThreadTitle(ref, environmentId) || reference.title?.trim() || gt`Open thread`;
  const open = useLinkedThreadOpen(environmentId, ref.environmentId);
  const linkProps = {
    className: "max-w-64 truncate underline underline-offset-2 hover:text-foreground",
    dir: textDirection(title),
  };
  return open === "direct" ? (
    <Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} {...linkProps}>
      {title}
    </Link>
  ) : (
    <Link
      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
      params={linkedThreadRouteParams({ viaEnvironmentId: environmentId, ...ref })}
      {...linkProps}
    >
      {title}
    </Link>
  );
}

function WebhookDeliveriesDialog({
  environmentId,
  task,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly onClose: () => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const deliveriesQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTaskWebhookDeliveries({
      environmentId,
      input: { id: task.id, acceptAnyOutcome: true },
    }),
    messages,
  );
  const [selectedId, setSelectedId] = useState<ScheduledTaskWebhookDeliverySummary["id"] | null>(
    null,
  );
  const selectedQuery = useEnvironmentQuery(
    selectedId === null
      ? null
      : serverEnvironment.scheduledTaskWebhookDelivery({
          environmentId,
          input: { id: task.id, deliveryId: selectedId, acceptAnyOutcome: true },
        }),
    messages,
  );
  const deliveries = deliveriesQuery.data?.deliveries ?? null;
  const selected = selectedQuery.data?.delivery ?? null;
  const error = selectedId === null ? deliveriesQuery.error : selectedQuery.error;
  const taskTitle = <bdi dir={textDirection(task.title)}>{task.title}</bdi>;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Deliveries, <Var>{taskTitle}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>Recent requests to this task's webhook URL.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          {selectedId !== null && selected === null && selectedQuery.error === null ? (
            <p className="text-sm text-muted-foreground" role="status">
              <T>Loading delivery…</T>
            </p>
          ) : selected ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge
                  variant={deliveryOutcomeVariant(
                    selected.pendingWindow ? "coalesced" : selected.outcome,
                  )}
                >
                  {webhookDeliveryLabel(selected, messages)}
                </Badge>
                <span>
                  {selected.method}, <ScheduledRelativeLabel value={selected.receivedAt} />
                </span>
                {selected.signatureVerified ? (
                  <span className="text-muted-foreground">
                    <T>Signature verified</T>
                  </span>
                ) : null}
              </div>
              {selected.error ? (
                <p
                  className={
                    selected.outcome === "filtered"
                      ? "text-sm text-muted-foreground"
                      : "text-sm text-destructive"
                  }
                >
                  {selected.error}
                </p>
              ) : null}
              <DeliveryBlock
                title={selected.pendingWindow ? gt`Scheduled run` : gt`Prompt sent to the agent`}
              >
                {selected.renderedPrompt ??
                  (selected.pendingWindow
                    ? gt`Run scheduled when the window closes; no run started yet.`
                    : gt`No run was started for this request.`)}
              </DeliveryBlock>
              {selected.missingFields.length > 0 ? (
                <p className="text-sm text-muted-foreground">
                  {gt`Empty placeholders: ${{ fields: selected.missingFields.join(", ") }}`}
                </p>
              ) : null}
              <DeliveryBlock title={gt`Headers`}>
                {Object.entries(selected.headers)
                  .map(([name, value]) => `${name}: ${value}`)
                  .join("\n")}
              </DeliveryBlock>
              {selected.query ? (
                <DeliveryBlock title={gt`Query`}>{selected.query}</DeliveryBlock>
              ) : null}
              <DeliveryBlock title={selected.bodyTruncated ? gt`Body (truncated)` : gt`Body`}>
                {selected.body || gt`(empty)`}
              </DeliveryBlock>
            </div>
          ) : selectedId !== null ? null : deliveries === null ? (
            <p className="text-sm text-muted-foreground" role="status">
              <T>Loading deliveries…</T>
            </p>
          ) : deliveries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No requests yet.</T>
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {deliveries.map((delivery) => (
                <li key={delivery.id}>
                  <button
                    type="button"
                    className="flex w-full flex-wrap items-center gap-2 py-2 text-left text-sm hover:bg-accent/40"
                    onClick={() => setSelectedId(delivery.id)}
                  >
                    <Badge
                      variant={deliveryOutcomeVariant(
                        delivery.pendingWindow ? "coalesced" : delivery.outcome,
                      )}
                    >
                      {webhookDeliveryLabel(delivery, messages)}
                    </Badge>
                    <span>{delivery.method}</span>
                    <span className="text-muted-foreground">
                      <ScheduledRelativeLabel value={delivery.receivedAt} />
                    </span>
                    {delivery.outcome === "filtered" && delivery.error ? (
                      <span className="text-muted-foreground">{delivery.error}</span>
                    ) : null}
                    {delivery.missingFields.length > 0 ? (
                      <span className="text-muted-foreground">
                        {gt`${plural(
                          { count: delivery.missingFields.length },
                          {
                            one: part`${{ count: delivery.missingFields.length }} empty placeholder`,
                            other: part`${{ count: delivery.missingFields.length }} empty placeholders`,
                          },
                        )}`}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          {selectedId !== null ? (
            <Button variant="outline" size="sm" onClick={() => setSelectedId(null)}>
              <T>Back</T>
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={deliveriesQuery.isPending}
              onClick={deliveriesQuery.refresh}
            >
              <T>Refresh</T>
            </Button>
          )}
          <DialogClose render={<Button size="sm" />}>
            <T>Done</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DeliveryBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label>{title}</Label>
      <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap break-all">
        {children}
      </pre>
    </div>
  );
}

function WebhookEndpointField({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canRotate = useAtomValue(
    serverEnvironment.rotateScheduledTaskWebhookToken.permissionAtom(environmentId),
  );
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "webhook URL",
      unavailableMessage: msg("Clipboard API is unavailable while copying webhook URL."),
      failureMessage: msg("Failed to copy webhook URL to the clipboard."),
    },
  });
  const rotate = useAtomCommand(serverEnvironment.rotateScheduledTaskWebhookToken, {
    label: "scheduled task rotate webhook token",
  });
  const [rotating, setRotating] = useState(false);
  const endpoint = task?.webhook;
  if (!task || !endpoint) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>The URL appears after you save.</T>
      </p>
    );
  }
  const { address: url, copyable, note } = webhookAddress(endpoint, httpBaseUrl, messages);
  const rotateUrl = async () => {
    const confirmed =
      (await requestConfirmDialog(
        `${gt`Rotate this webhook URL?`}\n${gt`The current URL stops working.`}`,
        {
          variant: "destructive",
        },
      )) ?? window.confirm(gt`Rotate this webhook URL? The current URL stops working.`);
    if (!confirmed) return;
    setRotating(true);
    const result = await rotate({ environmentId, input: { id: task.id } });
    setRotating(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not rotate webhook URL`,
          description: atomCommandFailureMessage(result, await getMessages()),
        }),
      );
    }
  };
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Input
          readOnly
          aria-label={gt`Webhook URL`}
          value={url}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button
          size="sm"
          variant="outline"
          type="button"
          disabled={!copyable}
          onClick={() => copyToClipboard(url, undefined)}
        >
          <CopyIcon />
          {isCopied ? gt`Copied` : gt`Copy`}
        </Button>
        <Button
          size="sm"
          variant="outline"
          type="button"
          disabled={rotating || !canRotate}
          onClick={() => void rotateUrl()}
        >
          <T context="verb, replace the webhook URL">Rotate</T>
        </Button>
      </div>
      {note !== null ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      {endpoint.url !== null ? <WebhookDeliveryMode environmentId={environmentId} /> : null}
    </div>
  );
}

function WebhookDeliveryMode({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const cloudLink = usePrimaryCloudLinkState();
  if (cloudLink.target?.environmentId !== environmentId || cloudLink.data === null) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {cloudLink.data.holdWebhooksWhileOffline
        ? gt`Held for up to 24 hours while this environment is offline. `
        : gt`Forwarded live. Requests fail while this environment is offline. `}
      <Link to="/settings/access" className="underline underline-offset-2">
        <T>Change in Sharing & access</T>
      </Link>
    </p>
  );
}

function ScheduledTaskEditorDialog({
  finalFocus,
  initialEnvironmentId,
  task,
  template,
  onClose,
}: {
  readonly finalFocus: (() => boolean) | undefined;
  readonly initialEnvironmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly template?: Partial<DraftState> | undefined;
  readonly onClose: () => void;
}) {
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      open
      // A stray click outside would discard the unsaved draft; Escape and Cancel still close it.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      {/* The form owns the draft so a keystroke re-renders it, not the dialog chrome. */}
      <DialogPopup className="max-w-2xl" {...(finalFocus && { finalFocus })}>
        <ScheduledTaskEditorForm
          initialEnvironmentId={initialEnvironmentId}
          task={task}
          template={template}
          saving={saving}
          onSavingChange={setSaving}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string> = {
  new_thread: msg("New thread each run"),
  continue: msg("One thread, continuing the conversation"),
  fresh_session: msg("One thread, fresh session each run"),
};

function useScheduledTaskThreadTitle(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): string | null {
  const ref = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const shellTitle = useQuietThreadShellSelector(ref, selectShellTitle);
  // The shell can omit older settled threads; their family read still carries the row.
  const family = useEnvironmentQuery(
    ref !== null && shellTitle === null
      ? threadFamilies.familyAtom(environmentId, ref.threadId)
      : null,
  );
  return (
    shellTitle ?? family.data?.threads.find((row) => row.id === threadId)?.title.trim() ?? null
  );
}

function ScheduledTaskDestination({
  environmentId,
  projectId,
  threadId,
  threadMode,
  disabled,
  onSelect,
  onThreadModeChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly threadId: ThreadId | null;
  readonly threadMode: ScheduledTaskThreadMode;
  readonly disabled: boolean;
  readonly onSelect: (threadId: ThreadId) => void;
  /** Absent on servers that predate thread modes. */
  readonly onThreadModeChange: ((mode: ScheduledTaskThreadMode) => void) | undefined;
}) {
  const messages = useMessages();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const threadTitle = useScheduledTaskThreadTitle(environmentId, threadId);
  const currentLabel =
    ref !== null
      ? threadTitle || gt`Thread ${{ id: ref.threadId }}`
      : threadMode === "new_thread"
        ? gt`New thread each run`
        : gt`Started by the first run`;
  const shells = useDestinationThreadShells(open);
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch(open && projectId ? [environmentId] : [], query, {
    titlesOnly: true,
    ...(projectId
      ? { projectIdsByEnvironment: { [environmentId]: [projectId as ProjectId] } }
      : {}),
  });
  const rows = scheduledTaskDestinationRows(shells, {
    environmentId,
    projectId,
    current: threadId === null ? null : { id: threadId, title: currentLabel },
    query,
    untitledTitle: gt`Untitled thread`,
  });
  const items = rows.map((row) => row.id);
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  const detail =
    threadMode === "new_thread"
      ? null
      : ref === null
        ? threadMode === "continue"
          ? gt`The first run starts a thread with the selected workspace and model. Later runs continue that conversation.`
          : gt`The first run starts a thread with the selected workspace and model. Later runs post there, each in a fresh session without earlier runs' context.`
        : threadMode === "continue"
          ? gt`Each run continues this conversation, in its workspace and with its current model.`
          : gt`Each run starts a fresh session in this thread, without earlier runs' context.`;
  return (
    <Field label={gt`Destination`} htmlFor="scheduled-task-destination">
      {onThreadModeChange ? (
        <Select
          value={threadMode}
          onValueChange={(value) => onThreadModeChange(value as ScheduledTaskThreadMode)}
        >
          <SelectTrigger size="sm" id="scheduled-task-destination">
            <SelectValue>{messages(THREAD_MODE_LABELS[threadMode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {(Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map((mode) => (
              <SelectItem key={mode} value={mode}>
                {messages(THREAD_MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      {threadMode !== "new_thread" ? (
        <Combobox
          items={items}
          filteredItems={items}
          filter={null}
          autoHighlight
          open={open && !disabled}
          onOpenChange={handleOpenChange}
          value={threadId}
          onValueChange={(value) => {
            if (value !== null && value !== threadId) onSelect(value);
            handleOpenChange(false);
          }}
        >
          <ComboboxTrigger
            id={
              onThreadModeChange
                ? "scheduled-task-destination-thread"
                : "scheduled-task-destination"
            }
            aria-label={onThreadModeChange ? gt`Destination thread` : undefined}
            disabled={disabled}
            render={<Button variant="outline" size="sm" />}
            className="w-full justify-between"
          >
            <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-left" dir={textDirection(currentLabel)}>
              {currentLabel}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </ComboboxTrigger>
          <ComboboxPopup align="start" side="bottom" className="w-80">
            <ComboboxSearchInput
              aria-label={gt`Search threads`}
              placeholder={gt`Search all threads...`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <ComboboxEmpty>
              <T>No threads found.</T>
            </ComboboxEmpty>
            <ComboboxList scrollAreaClassName="max-h-72">
              {rows.map((row, index) => (
                <ComboboxItem key={row.id} index={index} value={row.id}>
                  <span className="block truncate" dir={textDirection(row.title)}>
                    {row.title}
                  </span>
                </ComboboxItem>
              ))}
            </ComboboxList>
          </ComboboxPopup>
        </Combobox>
      ) : null}
      <div className="space-y-1 text-xs">
        {threadMode !== "new_thread" ? <p className="text-muted-foreground">{detail}</p> : null}
        {threadMode !== "new_thread" ? (
          <p className="text-muted-foreground">
            <T>Deleting the thread also deletes this task.</T>
          </p>
        ) : null}
      </div>
    </Field>
  );
}

function ScheduledTaskEditorForm({
  initialEnvironmentId,
  task,
  template,
  saving,
  onSavingChange: setSaving,
  onClose,
}: {
  readonly initialEnvironmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly template?: Partial<DraftState> | undefined;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onClose: () => void;
}) {
  const messages = useMessages();
  const locale = useLocale();
  const gt = useGT();
  const { scope, connectedEnvironments } = useSettingsScope();
  const [environmentId, setEnvironmentId] = useState(initialEnvironmentId);
  const environment = useEnvironment(environmentId);
  // Older servers reject one-time schedules, so offer Once only where it can save.
  const offersOnce =
    environment?.serverConfig?.environment.capabilities.oneTimeSchedules === true ||
    task?.schedule.type === "once";
  const offersThreadModes =
    environment?.serverConfig?.environment.capabilities.scheduledTaskThreadModes === true;
  const offersGateScripts =
    environment?.serverConfig?.environment.capabilities.scheduledTaskGateScripts === true;
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
    messages,
  );
  const allProjects = useProjects();
  const projectsOn = (id: EnvironmentId) =>
    allProjects.filter(
      (project) => project.environmentId === id && matchesScheduledTaskScope(scope, id, project.id),
    );
  const scopedProjects = projectsOn(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "scheduled task upsert",
  });
  const managedPolicy = useManagedPolicy(environmentId);
  const webhookDenial = managedCapabilityDenial(managedPolicy, "webhookTasks", messages);
  const [session, setSession] = useState(() => {
    const opened: DraftState = task
      ? taskToDraft(task)
      : {
          ...EMPTY_DRAFT,
          ...template,
          projectId: defaultScheduledTaskProjectId(scopedProjects, scope),
        };
    return { task, base: opened, draft: opened };
  });
  const { base, draft } = session;
  const setDraft = (update: (current: DraftState) => DraftState) =>
    setSession((current) => ({ ...current, draft: update(current.draft) }));
  // Only a loaded list counts: while disconnected `liveTask` is the task as it was when opened.
  const updatedTask = tasksQuery.data?.tasks.find((entry) => entry.id === draft.editingId);
  if (updatedTask && updatedTask !== session.task) {
    setSession({ task: updatedTask, ...rebaseTaskDraft(session, updatedTask) });
  }
  // Pinned first. The chosen project stays listed after it is archived.
  const projects = scopedProjects
    .filter(
      (project) =>
        project.archivedAt == null ||
        project.id === draft.projectId ||
        project.id === session.task?.projectId,
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // An empty field is only a mistake once someone tried to save.
  const [submitted, setSubmitted] = useState(false);
  const titleMissing = submitted && !draft.title.trim();
  const promptMissing = submitted && !draft.prompt.trim();
  const submissionPending = useRef(false);
  const editingTaskMissing =
    draft.editingId !== null &&
    tasksQuery.data !== null &&
    !tasksQuery.data.tasks.some((entry) => entry.id === draft.editingId);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const selectedDays = WEEKDAY_ORDER.filter((day) => draft.weekdays.has(day));
  const dayPresets = [
    { label: gt`Every day`, days: WEEKDAY_ORDER },
    { label: gt`Weekdays`, days: WEEKDAY_ORDER.slice(0, 5) },
    { label: gt`Weekends`, days: WEEKDAY_ORDER.slice(5) },
  ];
  const repeatLabel =
    dayPresets.find(
      (preset) =>
        preset.days.length === selectedDays.length &&
        preset.days.every((day) => draft.weekdays.has(day)),
    )?.label ?? selectedDays.map((day) => weekdayShortLabel(day, locale)).join(", ");
  const dayNames = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
  // Changes each minute, so the preview never names a run that has gone by.
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}Z`) + 59_999;
  const timeZone = tasksQuery.data?.timeZone;
  const scheduleDetail = ((): { label: string; detail?: string } | null => {
    const label = (schedule: ScheduledTask["schedule"]) =>
      scheduleLabel(schedule, timestampFormat, timeZone, undefined, messages, locale);
    const nextRun = (runAt: string) =>
      gt`Next run ${{ time: formatUpcomingTimestamp(runAt, timestampFormat, now, timeZone, messages) }}`;
    if (draft.scheduleMode === "fixed" && draft.timeOfDay) {
      const runAt = nextFixedRunAt(draft.timeOfDay, draft.weekdays, timeZone, now);
      return {
        label: label({
          type: "fixed_time",
          timeOfDay: draft.timeOfDay,
          weekdays: [...draft.weekdays],
        }),
        ...(runAt === null ? {} : { detail: nextRun(runAt) }),
      };
    }
    if (draft.scheduleMode === "once" && draft.runAt) {
      const runAt = new Date(draft.runAt);
      if (Number.isNaN(runAt.getTime())) return null;
      return {
        label: label({ type: "once", runAt: runAt.toISOString() }),
        detail: runAt.getTime() > now ? gt`Then it turns itself off` : gt`That time has passed`,
      };
    }
    const minutes = Number(draft.intervalMinutes);
    if (draft.scheduleMode === "interval" && minutes >= 1) {
      const { amount, unit } = splitInterval(draft.intervalMinutes);
      const count = Number(amount);
      const perDay = Math.round(1440 / minutes);
      return {
        label:
          unit === "days"
            ? gt`${plural({ count }, { one: "Every day", other: part`Every ${{ count }} days` })}`
            : unit === "hours"
              ? gt`${plural({ count }, { one: "Every hour", other: part`Every ${{ count }} hours` })}`
              : gt`${plural({ count }, { one: "Every minute", other: part`Every ${{ count }} minutes` })}`,
        ...(perDay > 1 ? { detail: gt`About ${{ count: perDay }} runs a day` } : {}),
      };
    }
    return null;
  })();
  const scheduleSummary =
    scheduleDetail === null || draft.enabled
      ? scheduleDetail
      : { label: scheduleDetail.label, detail: gt`Turned off, so it won't run` };
  const liveTask = tasksQuery.data
    ? (tasksQuery.data.tasks.find((entry) => entry.id === draft.editingId) ?? null)
    : task;
  const selectedProjectId = draft.projectId || projects[0]?.id || "";
  const selectedProject = projects.find((project) => project.id === selectedProjectId);
  const automaticBaseRef =
    draft.workspaceMode === "worktree" && !trimAsciiWhitespace(draft.baseRef);
  const automaticBaseRefs = usePaginatedBranches({
    environmentId,
    cwd: automaticBaseRef ? (selectedProject?.workspaceRoot ?? null) : null,
    query: "",
  });
  const worktreeBaseRef = scheduledTaskWorktreeBaseRef(draft.baseRef, automaticBaseRefs.refs);
  // Until the project's refs load, the automatic base would save as `main`. A failed lookup falls back to it.
  const automaticBaseRefLoading =
    automaticBaseRef &&
    selectedProject !== undefined &&
    automaticBaseRefs.data === null &&
    automaticBaseRefs.error === null;
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    selectedProject?.id ?? null,
  );

  const firstInstance = instanceEntries[0];
  const draftSelection = draft.modelSelection;
  const activeSelection =
    draftSelection &&
    instanceEntries.some((entry) => entry.instanceId === draftSelection.instanceId && entry.enabled)
      ? draftSelection
      : scheduledTaskDefaultModel({ settings, providers, managedPolicy }, selectedProject ?? null);
  const activeInstanceId =
    activeSelection?.instanceId ?? firstInstance?.instanceId ?? ("" as ProviderInstanceId);
  const activeModel = activeSelection?.model ?? "";
  const boundModelSelection = useThreadModelSelection(
    draft.threadId ? scopeThreadRef(environmentId, draft.threadId as ThreadId) : null,
  );
  // Bound runs use the thread's current model, so the locked picker shows that one.
  const shownSelection = draft.threadId
    ? boundModelSelection
    : { instanceId: activeInstanceId, model: activeModel };
  const shownInstanceId = shownSelection?.instanceId ?? activeInstanceId;
  const shownModel = shownSelection?.model ?? "";
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === activeInstanceId);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    shownInstanceId,
    shownModel,
    { keepHiddenSelection: true },
  );

  const advancedSummary = [
    messages(THREAD_MODE_LABELS[draft.threadMode]),
    draft.workspaceMode === "worktree" && !automaticBaseRefLoading ? worktreeBaseRef : "",
    offersGateScripts && draft.scheduleMode !== "webhook" && draft.gateScript.trim()
      ? gt`Gate script`
      : "",
    draft.scheduleMode === "webhook" && draft.filters.length > 0 ? gt`Filters` : "",
    draft.scheduleMode === "webhook" && draft.signatureEnabled ? gt`Require signature` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, messages) ?? error.message)
            : String(error),
      }),
    );
  };

  const submit = async () => {
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      submissionPending.current ||
      saving ||
      editingTaskMissing ||
      !connected ||
      tasksQuery.data === null ||
      automaticBaseRefLoading
    )
      return;
    const selection = activeSelection;
    setSubmitted(true);
    if (!draft.title.trim() || !draft.prompt.trim()) {
      document
        .getElementById(draft.title.trim() ? "scheduled-task-prompt" : "scheduled-task-title")
        ?.focus();
      return;
    }
    if (!projects.some((project) => project.id === selectedProjectId)) {
      reportFailure(gt`Choose a project`, gt`The task needs a project to run in.`);
      return;
    }
    if (selection === null) {
      reportFailure(gt`Choose a model`, gt`The task needs a model to run with.`);
      return;
    }
    const sendWebhookSettings = cannotInheritWebhookSettings(
      base.scheduleMode === "webhook" ? "webhook" : undefined,
      liveTask?.schedule.type,
    );
    if (
      draft.scheduleMode === "webhook" &&
      (sendWebhookSettings || webhookFilterDraftsChanged(draft.savedFilters, draft.filters))
    ) {
      const parsedFilters = parseWebhookFilterDrafts(draft.filters, messages);
      if ("error" in parsedFilters) {
        setAdvancedOpen(true);
        reportFailure(gt`Invalid filter`, parsedFilters.error);
        return;
      }
    }
    const schedule = scheduleFromDraft(draft, messages, sendWebhookSettings);
    if (schedule === null) {
      if (draft.scheduleMode === "webhook") setAdvancedOpen(true);
      for (const error of scheduleDraftErrors(draft, messages))
        reportFailure(error.title, error.description);
      return;
    }
    if (
      schedule.type === "webhook" &&
      schedule.signature &&
      (!schedule.signature.header ||
        (!schedule.signature.secret &&
          !(liveTask?.schedule.type === "webhook" && liveTask.webhook?.hasSecret)))
    ) {
      setAdvancedOpen(true);
      reportFailure(gt`Signing secret is required`, gt`Enter the signature header and secret.`);
      return;
    }
    if (
      schedule.type === "interval" &&
      (!Number.isSafeInteger(schedule.everyMs) || schedule.everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS)
    ) {
      reportFailure(gt`Invalid interval`, gt`Enter an interval of at least one minute.`);
      return;
    }
    if (schedule.type === "once" && !offersOnce) {
      reportFailure(
        gt`Once is not available here`,
        gt`This environment runs an older T3 Code. Update it to schedule a one-time task, or pick another schedule.`,
      );
      return;
    }
    if (draft.workspaceMode === "existing_worktree" && !draft.existingWorktreePath.trim()) {
      reportFailure(gt`Checkout path is required`, gt`Enter the path of the checkout to run in.`);
      return;
    }
    const workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy =
      draft.workspaceMode === "root"
        ? { type: "root" }
        : draft.workspaceMode === "existing_worktree"
          ? { type: "existing_worktree", worktreePath: draft.existingWorktreePath.trim() }
          : {
              type: "worktree",
              baseRef: worktreeBaseRef,
              startFromOrigin: draft.startFromOrigin,
            };
    const input: ScheduledTaskUpsertInput = {
      ...(draft.editingId ? { id: draft.editingId as ScheduledTaskId, requireExisting: true } : {}),
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      enabled: draft.enabled,
      schedule,
      projectId: selectedProjectId as ProjectId,
      threadId: draft.threadId ? (draft.threadId as ThreadId) : null,
      // A thread bound elsewhere during the edit is not the user's to drop.
      ...(draft.threadId === "" && base.threadId !== "" ? { unbindThread: true } : {}),
      ...(offersThreadModes ? { threadMode: draft.threadMode } : {}),
      // Only an edited mode is sent, so a stale form keeps a mode changed elsewhere.
      ...(draft.sendMode === (liveTask?.sendMode ?? "queue") ? {} : { sendMode: draft.sendMode }),
      workspaceStrategy,
      modelSelection: selection,
      // Tasks have no mode picker; a mode above the administrator's ceiling would fail every run.
      runtimeMode:
        clampManagedRuntimeMode(environment?.serverConfig?.managedPolicy, draft.runtimeMode) ??
        draft.runtimeMode,
      interactionMode: draft.interactionMode,
      ...(offersGateScripts ? { gateScript: draft.gateScript.trim() || null } : {}),
      creationSource: "web",
    };
    // Lock before React renders, and keep successful creates locked until the form closes.
    submissionPending.current = true;
    setSaving(true);
    const result = await upsertTask({ environmentId, input });
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not save scheduled task`, squashAtomCommandFailure(result));
      }
      return;
    }
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{draft.editingId ? gt`Edit task` : gt`New task`}</DialogTitle>
        <DialogDescription className="sr-only">
          <T>Choose what the agent runs, when and where.</T>
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        {/* Fieldsets default to min-width: min-content, which lets one wide control widen the form past the dialog. */}
        <fieldset disabled={saving} className="min-w-0 space-y-5">
          {!connected ? (
            <p className="text-sm text-destructive">
              <T>Reconnect this environment before saving.</T>
            </p>
          ) : null}
          {tasksQuery.error ? (
            <p className="text-sm text-destructive" role="status">
              {tasksQuery.error}
            </p>
          ) : null}
          {editingTaskMissing ? (
            <p className="text-xs text-destructive" role="status">
              <T>This scheduled task no longer exists.</T>
            </p>
          ) : null}
          <div className="overflow-hidden rounded-xl border border-input bg-background shadow-xs/5 transition-colors has-[[data-slot=input]:focus-visible,[data-slot=textarea]:focus-visible]:border-ring dark:bg-input/20">
            <ComposerFieldLabel
              htmlFor="scheduled-task-title"
              problem={titleMissing ? gt`Add a name` : null}
            >
              <T>Name</T>
            </ComposerFieldLabel>
            <div className="px-1 text-base font-medium sm:text-sm">
              <Input
                unstyled
                id="scheduled-task-title"
                aria-invalid={titleMissing || undefined}
                aria-describedby={titleMissing ? "scheduled-task-title-problem" : undefined}
                dir={textDirection(draft.title)}
                placeholder={gt`e.g. Check for Sentry issues`}
                value={draft.title}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, title: event.target.value }))
                }
              />
            </div>
            <ComposerFieldLabel
              htmlFor="scheduled-task-prompt"
              problem={promptMissing ? gt`Add a prompt` : null}
              className="border-t border-border/60"
            >
              <T>Prompt</T>
            </ComposerFieldLabel>
            <div className="px-1 text-base sm:text-sm">
              <Textarea
                unstyled
                id="scheduled-task-prompt"
                aria-invalid={promptMissing || undefined}
                aria-describedby={promptMissing ? "scheduled-task-prompt-problem" : undefined}
                rows={5}
                placeholder={gt`What should the agent do each time this runs?`}
                dir={markdownProseDirection(draft.prompt)}
                value={draft.prompt}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, prompt: event.target.value }))
                }
              />
            </div>
            <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
              <ProviderModelPicker
                environmentId={environmentId}
                // The saved selection only seeds new threads; bound runs ignore it.
                disabled={saving || !connected || draft.threadId !== ""}
                activeInstanceId={shownInstanceId}
                model={shownModel}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={modelOptionsByInstance}
                isComposerOwned={false}
                settingLabel={gt`Model`}
                onInstanceModelChange={(instanceId, model) => {
                  if (instanceId === activeSelection?.instanceId && model === activeSelection.model)
                    return;
                  setDraft((current) => ({
                    ...current,
                    modelSelection: createModelSelection(instanceId, model),
                  }));
                }}
              />
              {!draft.threadId && activeSelection && activeEntry ? (
                <TraitsPicker
                  provider={activeEntry.driverKind}
                  models={activeEntry.models}
                  model={activeModel}
                  modelOptions={activeSelection.options ?? []}
                  allowPromptInjectedEffort={false}
                  // The row wraps, so a choice that shapes every run shows in full.
                  triggerClassName="max-w-full sm:max-w-full"
                  includePlanAgent={selectsPlanAgent(activeSelection.options)}
                  disabled={saving || !connected}
                  onModelOptionsChange={(options) =>
                    setDraft((current) => ({
                      ...current,
                      modelSelection: createModelSelection(activeInstanceId, activeModel, options),
                    }))
                  }
                />
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1 border-t border-border/60 bg-muted/40 px-2 py-1.5">
              {connectedEnvironments.length > 1 ? (
                <Select
                  value={environmentId}
                  disabled={task !== null || saving}
                  onValueChange={(id) => {
                    const next = connectedEnvironments.find((entry) => entry.environmentId === id);
                    if (!next) return;
                    setEnvironmentId(next.environmentId);
                    setDraft((current) => ({
                      ...unbindDraftFromThread(current),
                      projectId: defaultScheduledTaskProjectId(
                        projectsOn(next.environmentId),
                        scope,
                      ),
                      modelSelection: null,
                      baseRef: "",
                      startFromOrigin: true,
                      existingWorktreePath: "",
                    }));
                  }}
                >
                  <SelectTrigger
                    variant="ghost"
                    size="sm"
                    className="min-w-0 max-w-full"
                    aria-label={gt`Runs on`}
                  >
                    <SelectValue>
                      <span className="flex min-w-0 items-center gap-2">
                        <EnvironmentMachineIcon
                          kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
                          className="size-4"
                        />
                        <span
                          className="truncate"
                          dir={environment ? textDirection(environment.label) : undefined}
                        >
                          {environment?.label ?? gt`Unavailable environment`}
                        </span>
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {connectedEnvironments.map((entry) => {
                      const { secondary } = settingsScopeEnvironmentLabels(
                        entry,
                        connectedEnvironments,
                      );
                      return (
                        <SelectItem
                          key={entry.environmentId}
                          value={entry.environmentId}
                          label={entry.label}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <EnvironmentMachineIcon
                              kind={resolveEnvironmentMachineKind(entry.serverConfig)}
                              className="size-4"
                            />
                            <span className="min-w-0">
                              <span className="block truncate" dir={textDirection(entry.label)}>
                                {entry.label}
                              </span>
                              {secondary ? (
                                <span className="block max-w-72 truncate text-xs text-muted-foreground">
                                  {secondary}
                                </span>
                              ) : null}
                            </span>
                          </span>
                        </SelectItem>
                      );
                    })}
                  </SelectPopup>
                </Select>
              ) : null}
              <Select
                value={selectedProjectId}
                onValueChange={(projectId) =>
                  setDraft((current) => changeDraftProject(current, projectId ?? "", session.task))
                }
              >
                <SelectTrigger
                  variant="ghost"
                  size="sm"
                  className="min-w-0 max-w-full"
                  aria-label={gt`Project`}
                >
                  <FolderIcon />
                  <SelectValue
                    placeholder={gt`Select a project`}
                    dir={selectedProject ? textDirection(selectedProject.title) : undefined}
                  >
                    {selectedProject?.title}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id} label={project.title}>
                      <span className="block truncate" dir={textDirection(project.title)}>
                        {project.title}
                      </span>
                      {allProjects.some(
                        (other) =>
                          other.title === project.title &&
                          (other.environmentId !== project.environmentId ||
                            other.id !== project.id),
                      ) ? (
                        <span
                          dir="ltr"
                          className="block max-w-72 truncate text-xs text-muted-foreground"
                        >
                          {project.workspaceRoot}
                        </span>
                      ) : null}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Select
                value={draft.workspaceMode}
                onValueChange={(value) =>
                  setDraft((current) => ({ ...current, workspaceMode: value as WorkspaceMode }))
                }
              >
                <SelectTrigger
                  variant="ghost"
                  size="sm"
                  className="min-w-0 max-w-full"
                  aria-label={gt`Workspace`}
                >
                  <GitBranchIcon />
                  <SelectValue>{messages(WORKSPACE_MODE_LABELS[draft.workspaceMode])}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="worktree">
                    <T>Create a new worktree</T>
                  </SelectItem>
                  <SelectItem value="root">
                    <T>Use the project checkout</T>
                  </SelectItem>
                  <SelectItem value="existing_worktree">
                    <T>Use a specific checkout</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
          </div>
          {draft.workspaceMode === "existing_worktree" ? (
            <Field label={gt`Checkout path`} htmlFor="scheduled-task-checkout">
              <Input
                id="scheduled-task-checkout"
                dir="ltr"
                value={draft.existingWorktreePath}
                placeholder="/path/to/checkout"
                onChange={(event) =>
                  setDraft((current) => ({
                    ...current,
                    existingWorktreePath: resolvePastedPath(
                      current.existingWorktreePath,
                      event.target.value,
                    ),
                  }))
                }
              />
            </Field>
          ) : null}

          <section className="space-y-3">
            {session.task?.schedule.type === "interval" &&
            session.task.schedule.everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS ? (
              <p className="text-sm text-muted-foreground" role="status">
                <T>
                  This task uses a legacy interval below one minute. Saving updates it to at least
                  one minute.
                </T>
              </p>
            ) : null}
            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Schedule</T>
              </Label>
              <SettingsInset divided>
                <div className="p-1.5">
                  <ToggleGroup
                    className="w-full flex-wrap *:flex-1"
                    aria-label={gt`Schedule type`}
                    value={[draft.scheduleMode]}
                    onValueChange={(values) => {
                      const mode = values[0] as ScheduleMode | undefined;
                      if (
                        mode === "fixed" ||
                        mode === "once" ||
                        mode === "interval" ||
                        mode === "webhook"
                      )
                        setDraft((current) => {
                          const suggested =
                            mode === "once" && !current.runAt ? nextLocalHour(Date.now()) : null;
                          return {
                            ...current,
                            scheduleMode: mode,
                            // Keep the instant too, so an hour that repeats when clocks go back stays exact.
                            ...(suggested === null
                              ? {}
                              : {
                                  runAt: toDateTimeLocalValue(suggested),
                                  savedRunAt: suggested.toISOString(),
                                }),
                            prompt:
                              mode === "webhook" && !current.prompt.trim()
                                ? DEFAULT_WEBHOOK_PROMPT
                                : current.prompt,
                          };
                        });
                    }}
                  >
                    <Toggle value="fixed">
                      <T>At a time</T>
                    </Toggle>
                    {offersOnce || draft.scheduleMode === "once" ? (
                      <Toggle value="once">
                        <T>Once</T>
                      </Toggle>
                    ) : null}
                    <Toggle value="interval">
                      <T>Interval</T>
                    </Toggle>
                    <Toggle
                      value="webhook"
                      disabled={webhookDenial !== undefined && draft.scheduleMode !== "webhook"}
                    >
                      <T>Webhook</T>
                    </Toggle>
                  </ToggleGroup>
                </div>
                {/* A disabled task still saves, so keep its fields reachable for fixing. */}
                {draft.scheduleMode === "webhook" ? (
                  webhookDenial !== undefined && draft.enabled ? null : (
                    <div className="space-y-2 p-3">
                      <WebhookEndpointField environmentId={environmentId} task={liveTask} />
                      <p className="text-xs text-muted-foreground">
                        {draft.enabled ? null : (
                          <>{gt`Turned off, so requests don't run it yet.`} </>
                        )}
                        {gt`Each request runs the prompt. Use ${{ bodyPath: "{{body.path}}" }}, ${{ headerName: "{{headers.name}}" }}, ${{ queryName: "{{query.name}}" }}, ${{ body: "{{body}}" }} or ${{ request: "{{request}}" }} in the prompt; only what it names reaches the agent.`}
                      </p>
                    </div>
                  )
                ) : draft.scheduleMode === "once" ? (
                  <ScheduleRow
                    label={gt({ context: "a date and time" })`Run on`}
                    htmlFor="scheduled-task-run-at"
                  >
                    <Input
                      type="datetime-local"
                      id="scheduled-task-run-at"
                      nativeInput
                      size="sm"
                      className="w-56 max-w-full"
                      value={draft.runAt}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, runAt: event.target.value }))
                      }
                    />
                  </ScheduleRow>
                ) : draft.scheduleMode === "fixed" ? (
                  <ScheduleRow label={gt`Repeat`} htmlFor="scheduled-repeat">
                    <Menu>
                      <MenuTrigger
                        render={
                          <SelectButton
                            size="sm"
                            id="scheduled-repeat"
                            className="w-48 max-w-full"
                          />
                        }
                      >
                        <span className="truncate">{repeatLabel}</span>
                      </MenuTrigger>
                      <MenuPopup align="start" className="w-(--anchor-width)">
                        {dayPresets.map((preset) => (
                          <MenuItem
                            key={preset.label}
                            onClick={() =>
                              setDraft((current) => ({
                                ...current,
                                weekdays: new Set(preset.days),
                              }))
                            }
                          >
                            {preset.label}
                          </MenuItem>
                        ))}
                        <MenuSeparator />
                        {WEEKDAY_ORDER.map((day) => (
                          <MenuCheckboxItem
                            key={day}
                            indicatorPlacement="end"
                            closeOnClick={false}
                            checked={draft.weekdays.has(day)}
                            disabled={draft.weekdays.size === 1 && draft.weekdays.has(day)}
                            onCheckedChange={(checked) =>
                              setDraft((current) => {
                                const weekdays = new Set(current.weekdays);
                                if (checked) weekdays.add(day);
                                else if (weekdays.size > 1) weekdays.delete(day);
                                return { ...current, weekdays };
                              })
                            }
                          >
                            {dayNames.format(Date.UTC(2023, 0, 1 + day))}
                          </MenuCheckboxItem>
                        ))}
                      </MenuPopup>
                    </Menu>
                  </ScheduleRow>
                ) : (
                  <ScheduleRow label={gt`Run every`} htmlFor="scheduled-task-interval">
                    <IntervalField
                      minutes={draft.intervalMinutes}
                      onChange={(intervalMinutes) =>
                        setDraft((current) => ({ ...current, intervalMinutes }))
                      }
                    />
                  </ScheduleRow>
                )}
                {draft.scheduleMode === "fixed" ? (
                  <ScheduleRow label={gt`Run at`} htmlFor="scheduled-task-time">
                    <Input
                      type="time"
                      id="scheduled-task-time"
                      nativeInput
                      size="sm"
                      className="w-48 max-w-full"
                      value={draft.timeOfDay}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, timeOfDay: event.target.value }))
                      }
                    />
                  </ScheduleRow>
                ) : null}
                {scheduleSummary === null ? null : (
                  <div
                    role="status"
                    className="flex flex-wrap items-center gap-x-2 gap-y-0.5 bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground"
                  >
                    <CalendarClockIcon aria-hidden className="size-3.5 shrink-0" />
                    <span className="font-medium text-foreground">{scheduleSummary.label}</span>
                    {scheduleSummary.detail ? (
                      <span className="ms-auto">{scheduleSummary.detail}</span>
                    ) : null}
                  </div>
                )}
              </SettingsInset>
            </div>
            {webhookDenial !== undefined ? (
              <ManagedNotice>
                {draft.scheduleMode === "webhook"
                  ? gt`${{ webhookDenial }} Switch this task to a time or an interval, or turn it off, to save it.`
                  : webhookDenial}
              </ManagedNotice>
            ) : null}
          </section>

          {/* With the task, not among the footer's actions, which a phone stacks in reverse. */}
          <div className="flex min-h-8 items-center justify-between gap-4 border-t border-border/60 pt-3">
            <Label htmlFor="scheduled-task-enabled">
              <T>Enabled</T>
            </Label>
            <Switch
              id="scheduled-task-enabled"
              checked={draft.enabled}
              onCheckedChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
            />
          </div>

          <div className="border-t border-border/60 pt-3">
            <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
              <CollapsibleTrigger className="group flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <ChevronDownIcon className="size-3.5 shrink-0 -rotate-90 text-muted-foreground transition-transform group-data-panel-open:rotate-0 motion-reduce:transition-none rtl:rotate-90 rtl:group-data-panel-open:rotate-0" />
                <span className="shrink-0 font-medium">
                  <T>Advanced</T>
                </span>
                {!advancedOpen ? (
                  <span className="min-w-0 flex-1 truncate text-end text-xs text-muted-foreground">
                    {advancedSummary}
                  </span>
                ) : null}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="@container space-y-4 pt-3">
                  <div className="grid min-w-0 items-start gap-4 @lg:grid-cols-2">
                    <ScheduledTaskDestination
                      environmentId={environmentId}
                      projectId={selectedProjectId}
                      threadId={draft.threadId ? (draft.threadId as ThreadId) : null}
                      threadMode={draft.threadMode}
                      // Without thread modes there is no way back to a new thread each run, so stay read-only.
                      disabled={saving || !connected || !offersThreadModes}
                      onSelect={(threadId) => setDraft((current) => ({ ...current, threadId }))}
                      onThreadModeChange={
                        offersThreadModes
                          ? (threadMode) =>
                              setDraft((current) => ({
                                ...(threadMode === "new_thread"
                                  ? unbindDraftFromThread(current)
                                  : current),
                                threadMode,
                              }))
                          : undefined
                      }
                    />

                    {draft.threadMode === "continue" &&
                    environment?.serverConfig?.environment.capabilities.scheduledTaskSendMode ===
                      true ? (
                      <Field
                        label={gt({ context: "how a scheduled task sends its prompt" })`Delivery`}
                        htmlFor="scheduled-task-send-mode"
                      >
                        <Select
                          value={draft.sendMode}
                          onValueChange={(value) =>
                            setDraft((current) => ({
                              ...current,
                              sendMode: value as ScheduledTaskSendMode,
                            }))
                          }
                        >
                          <SelectTrigger size="sm" id="scheduled-task-send-mode">
                            <SelectValue>
                              {messages(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].label)}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {SCHEDULED_TASK_SEND_MODES.map((mode) => (
                              <SelectItem
                                key={mode}
                                value={mode}
                                label={messages(SCHEDULED_TASK_SEND_MODE_COPY[mode].label)}
                              >
                                {messages(SCHEDULED_TASK_SEND_MODE_COPY[mode].label)}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                        <p className="text-xs text-muted-foreground">
                          {messages(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].description)}
                        </p>
                      </Field>
                    ) : null}
                    {draft.workspaceMode === "worktree" ? (
                      <Field label={gt`Base branch`} htmlFor="scheduled-task-base-ref">
                        <WorktreeBaseBranchPicker
                          key={`${environmentId}:${selectedProjectId}`}
                          id="scheduled-task-base-ref"
                          environmentId={environmentId}
                          cwd={selectedProject?.workspaceRoot ?? null}
                          value={automaticBaseRefLoading ? "" : worktreeBaseRef}
                          onValueChange={(baseRef) =>
                            setDraft((current) => ({ ...current, baseRef }))
                          }
                          startFromOrigin={draft.startFromOrigin}
                          onStartFromOriginChange={(startFromOrigin) =>
                            setDraft((current) => ({ ...current, startFromOrigin }))
                          }
                          disabled={saving || !connected}
                        />
                      </Field>
                    ) : null}
                  </div>
                  {offersGateScripts && draft.scheduleMode !== "webhook" ? (
                    <div className="space-y-2">
                      <Field
                        label={gt`Gate script`}
                        hint={gt`optional`}
                        htmlFor="scheduled-task-gate"
                      >
                        <Input
                          dir="ltr"
                          id="scheduled-task-gate"
                          placeholder={scheduledTaskGateScriptExample(
                            environment.serverConfig.environment.platform.os,
                          )}
                          value={draft.gateScript}
                          onChange={(event) =>
                            setDraft((current) => ({ ...current, gateScript: event.target.value }))
                          }
                        />
                      </Field>
                      <p className="text-xs text-muted-foreground">
                        <T>Runs before each scheduled run. The agent starts only if it exits 0.</T>
                      </p>
                    </div>
                  ) : null}
                  {draft.scheduleMode === "webhook" &&
                  (webhookDenial === undefined || !draft.enabled) ? (
                    <div className="space-y-4 border-t border-border/60 pt-4">
                      <Field
                        label={gt`Skip requests older than`}
                        hint={gt`minutes, optional`}
                        htmlFor="scheduled-task-max-age"
                      >
                        <Input
                          id="scheduled-task-max-age"
                          type="number"
                          nativeInput
                          min={1}
                          max={MAX_WEBHOOK_DELIVERY_AGE_MINUTES}
                          placeholder={gt`Run every request`}
                          value={draft.maxDeliveryAgeMinutes}
                          onChange={(event) =>
                            setDraft((current) => ({
                              ...current,
                              maxDeliveryAgeMinutes: event.target.value,
                            }))
                          }
                        />
                      </Field>
                      <WebhookFiltersField
                        filters={draft.filters}
                        onChange={(filters) => setDraft((current) => ({ ...current, filters }))}
                      />
                      <Field
                        label={gt`Duplicate request key`}
                        hint={gt`template, optional`}
                        htmlFor="scheduled-task-replay-key"
                      >
                        <Input
                          id="scheduled-task-replay-key"
                          placeholder="{{headers.delivery-id}}"
                          value={draft.replayKey}
                          onChange={(event) =>
                            setDraft((current) => ({ ...current, replayKey: event.target.value }))
                          }
                        />
                      </Field>
                      <p className="text-xs text-muted-foreground">
                        <T>Requests with the same key run only once within 7 days.</T>
                      </p>
                      <Field
                        label={gt`Coalesce key`}
                        hint={gt`template, optional`}
                        htmlFor="scheduled-task-coalesce-key"
                      >
                        <Input
                          id="scheduled-task-coalesce-key"
                          placeholder="{{body.id}}"
                          value={draft.coalesceKey}
                          onChange={(event) =>
                            setDraft((current) => ({ ...current, coalesceKey: event.target.value }))
                          }
                        />
                      </Field>
                      <Field
                        label={gt`Coalesce window`}
                        hint={gt`seconds, 10–3600`}
                        htmlFor="scheduled-task-coalesce-window"
                      >
                        <Input
                          id="scheduled-task-coalesce-window"
                          type="number"
                          nativeInput
                          min={10}
                          max={3600}
                          placeholder="120"
                          value={draft.coalesceWindowSeconds}
                          onChange={(event) =>
                            setDraft((current) => ({
                              ...current,
                              coalesceWindowSeconds: event.target.value,
                            }))
                          }
                        />
                      </Field>
                      <p className="text-xs text-muted-foreground">
                        <T>
                          Coalescing runs the latest payload once when the window from the first
                          delivery closes. Empty keys run normally.
                        </T>
                      </p>
                      <div className="flex items-center justify-between gap-4">
                        <div className="min-w-0 space-y-1">
                          <Label htmlFor="scheduled-task-signature">
                            <T>Require signature</T>
                          </Label>
                          <p className="text-sm text-muted-foreground">
                            <T>
                              Reject requests without a valid HMAC-SHA256 signature of the body.
                            </T>
                          </p>
                        </div>
                        <Switch
                          id="scheduled-task-signature"
                          checked={draft.signatureEnabled}
                          onCheckedChange={(signatureEnabled) =>
                            setDraft((current) => ({ ...current, signatureEnabled }))
                          }
                        />
                      </div>
                      {draft.signatureEnabled ? (
                        <div className="grid gap-3 @lg:grid-cols-2">
                          <Field label={gt`Header`} htmlFor="scheduled-task-signature-header">
                            <Input
                              id="scheduled-task-signature-header"
                              value={draft.signatureHeader}
                              onChange={(event) =>
                                setDraft((current) => ({
                                  ...current,
                                  signatureHeader: event.target.value,
                                }))
                              }
                            />
                          </Field>
                          <Field label={gt`Prefix`} htmlFor="scheduled-task-signature-prefix">
                            <Input
                              id="scheduled-task-signature-prefix"
                              value={draft.signaturePrefix}
                              placeholder={gt`None`}
                              onChange={(event) =>
                                setDraft((current) => ({
                                  ...current,
                                  signaturePrefix: event.target.value,
                                }))
                              }
                            />
                          </Field>
                          <Field label={gt`Encoding`} htmlFor="scheduled-task-signature-encoding">
                            <Select
                              value={draft.signatureEncoding}
                              onValueChange={(value) =>
                                setDraft((current) => ({
                                  ...current,
                                  signatureEncoding: value === "base64" ? "base64" : "hex",
                                }))
                              }
                            >
                              <SelectTrigger size="sm" id="scheduled-task-signature-encoding">
                                <SelectValue>{draft.signatureEncoding}</SelectValue>
                              </SelectTrigger>
                              <SelectPopup>
                                <SelectItem value="hex">hex</SelectItem>
                                <SelectItem value="base64">base64</SelectItem>
                              </SelectPopup>
                            </Select>
                          </Field>
                          <Field label={gt`Secret`} htmlFor="scheduled-task-signature-secret">
                            <Input
                              id="scheduled-task-signature-secret"
                              type="password"
                              autoComplete="off"
                              value={draft.signatureSecret}
                              placeholder={
                                liveTask?.schedule.type === "webhook" && liveTask.webhook?.hasSecret
                                  ? gt`Unchanged`
                                  : gt`Shared secret`
                              }
                              onChange={(event) =>
                                setDraft((current) => ({
                                  ...current,
                                  signatureSecret: event.target.value,
                                }))
                              }
                            />
                          </Field>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        </fieldset>
      </DialogPanel>

      <DialogFooter>
        <DialogClose render={<Button variant="ghost" size="sm" disabled={saving} />}>
          <T>Cancel</T>
        </DialogClose>
        <Button
          size="sm"
          disabled={
            !canOperate ||
            saving ||
            editingTaskMissing ||
            !connected ||
            !tasksQuery.data ||
            automaticBaseRefLoading ||
            (draft.enabled && draft.scheduleMode === "webhook" && webhookDenial !== undefined)
          }
          onClick={() => void submit()}
        >
          {draft.editingId ? gt`Save task` : gt`Create task`}
        </Button>
      </DialogFooter>
    </>
  );
}
