import { TaskHealth } from "./ScheduledTaskHealth";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  Clock3Icon,
  CopyIcon,
  FolderPlusIcon,
  MessageSquareIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  LinkedScheduledTask,
  LinkedScheduledTaskMachine,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  ScheduledTask,
  ScheduledTaskId,
  ScheduledTaskPlacement,
  ScheduledTaskThreadMode,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import {
  MAX_RUN_CONDITION_TIMEOUT_SECONDS,
  MAX_SCHEDULED_TASK_DESCRIPTION_LENGTH,
  MAX_SCHEDULED_TASK_MAX_LIVE_RUNS,
  isScheduledTaskRevisionConflict,
  scheduledTaskMachineOrderWitness,
} from "@t3tools/contracts";
import {
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseWebhookFilterDrafts,
  removeWebhookFilterDraft,
  WEBHOOK_FILTER_OPS,
  type WebhookFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import {
  liveRunLimitDraft,
  liveRunLimitHelpText,
  liveRunLimitInput,
  liveRunLimitInvalidText,
  offersLiveRunLimit,
  runConditionDraft,
  runConditionHelpText,
  runConditionInput,
  runConditionInvalidText,
} from "@t3tools/client-runtime/scheduled-task-run-condition";
import {
  defaultCatchUpMissedRun,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_THREAD_FOLDER_LENGTH,
  MAX_WEBHOOK_FILTERS,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ProviderInstanceId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { getFormattingLocale, msg, t, tn, tx, type Message } from "~/i18n";
import { isElectron } from "../../env";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { usePrimaryCloudLinkState } from "../../cloud/cloudLinkState";
import { requestConfirmDialog } from "../../confirmDialog";
import { webhookAddress } from "@t3tools/client-runtime/webhook-address";
import { Link, useBlocker, useNavigate, useRouter } from "@tanstack/react-router";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { useSaveScheduledTaskFolder } from "../../hooks/useScheduledTaskFolders";
import {
  supportsScheduledTaskPlacement,
  useSetScheduledTaskPlacement,
} from "../../hooks/useSetScheduledTaskPlacement";
import {
  useEnvironment,
  useEnvironmentHttpBaseUrl,
  useEnvironments,
  type EnvironmentPresentation,
} from "../../state/environments";
import { useProjects, useThreadShell, useVisibleThreadShells } from "../../state/entities";
import { supportsScheduledTaskGroups } from "../../state/scheduledTaskStats";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { providerDriverDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  resolveScheduledTaskPlacement,
  scheduledTaskPlacementOptions,
} from "@t3tools/client-runtime/scheduled-task-pins";
import {
  scheduledTaskGroupLabels,
  scheduledTaskGroupUpsertField,
} from "@t3tools/client-runtime/scheduled-task-groups";
import {
  describeOneMachineLinkWarning,
  effectiveOneMachineOrder,
  machineOrderToSave,
  moveMachine,
  newestProjectMachineOrder,
  oneMachineLinkWarnings,
  seedMachineOrder,
  sharedProjectReference,
  toggleSharedExclusion,
  visibleMachineOrder,
  sharedUpsertField,
} from "@t3tools/client-runtime/scheduled-task-sharing";
import { linkedProjectName } from "@t3tools/client-runtime/linked-scheduled-tasks";
import {
  sharedScheduledTaskSnapshotsAtom,
  supportsSharedScheduledTasks,
} from "../../state/sharedScheduledTasks";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { usePaginatedBranches, useThreadSearch } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useInheritedDefaultModelSelection } from "../../state/inheritedDefaultModel";
import { threadEnvironment, threadFamilies } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestNewFolderName } from "../ThreadFolderNameDialog";
import { WorktreeBaseBranchPicker } from "../WorktreeBaseBranchPicker";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ConnectionStatusDot, connectionPhaseDotClassName } from "../ConnectionStatusDot";
import {
  AuthOrchestrationOperateScope,
  clampManagedRuntimeMode,
  managedCapabilityDenial,
} from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import { isAutoModePickSelected, autoModePick } from "@t3tools/shared/serverSettings";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ManagedNotice } from "../ManagedPolicy";
import { readEnvironmentScope } from "~/state/session";
import { useSettingsScope } from "./SettingsScopeContext";
import { EnvironmentRow } from "./EnvironmentRow";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import {
  changeDraftProject,
  copyTaskDraft,
  matchingProjectId,
  moveDraftToThread,
  scheduleDraftErrors,
  scheduledTaskDestinationThreads,
  toDateTimeLocalValue,
  defaultScheduledTaskProjectId,
  matchesScheduledTaskScope,
  runConditionLostOnTarget,
  scheduleFromDraft,
  scheduleLabel,
  pickedScheduledTaskModel,
  scheduledTaskDefaultModel,
  WEEKDAY_LABELS,
  taskToDraft,
  unbindDraftFromThread,
  type DraftState,
  type ScheduleMode,
  type ScheduledTaskSheetView,
  type WorkspaceMode,
  WEBHOOK_SIGNATURE_DEFAULTS,
  withScheduledTaskSheet,
} from "./scheduledTasksSettings.logic";
import {
  effectivePromptSource,
  promptFileDraftProblem,
  promptFileLostOnTarget,
  promptFileReadFor,
  promptUpsertFields,
  type PromptSource,
} from "@t3tools/client-runtime/scheduled-task-prompt-file";
import {
  scheduledTaskDescriptionField,
  scheduledTaskDescriptionUnsupported,
  scheduledTaskPreview,
} from "@t3tools/client-runtime/scheduled-task-description";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import {
  Autocomplete,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import { Label } from "../ui/label";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { ToggleGroup, Toggle } from "../ui/toggle-group";
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription, EmptyMedia } from "../ui/empty";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { withModelSelectionOptions } from "@t3tools/shared/model";
import { Checkbox } from "../ui/checkbox";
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
  Sheet,
  SheetClose,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "../ui/sheet";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { RailGroupTabs } from "../sidebar/RailGroupTabs";
import { WorkspacePageActions, WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
} from "./settingsLayout";
import {
  ScheduledTaskList,
  ScheduledTaskEnvironmentSection,
  scheduledTasksListAtom,
  useLinkedMachineTasks,
} from "./ScheduledTaskList";
import { type EditorSource, type ScheduledTaskActions } from "./ScheduledTasksTable";
import { WebhookDeliveries } from "./ScheduledTaskWebhookDeliveries";
import {
  RunStatusBadge,
  ScheduledRelativeLabel,
  TaskFailingCheck,
  TaskMachineLabel,
  TaskNextRun,
  TaskNoWorkSkip,
  TaskProjectLabel,
} from "./ScheduledTaskParts";

const SCHEDULE_CHECK_EXAMPLE = "node ~/scripts/has-work.mjs";

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const WEEKDAY_SHORT = [
  msg("Su"),
  msg("Mo"),
  msg("Tu"),
  msg("We"),
  msg("Th"),
  msg("Fr"),
  msg("Sa"),
] as const;

// Thread ids are trimmed, so the leading space keeps this from matching one.
const NEW_THREAD_DESTINATION = " new-thread";

const WORKSPACE_MODE_LABELS: Record<WorkspaceMode, Message> = {
  worktree: msg("Create a new worktree"),
  root: msg("Use the project checkout"),
  existing_worktree: msg("Use a specific checkout"),
};

const IN_FILTER_EXAMPLE = "opened, reopened";
const EQUALS_FILTER_EXAMPLE = "opened";

const EMPTY_DRAFT: DraftState = {
  editingId: null,
  title: "",
  description: "",
  savedDescription: "",
  prompt: "",
  promptSource: "text",
  promptFile: "",
  savedPromptFile: null,
  promptLastRead: null,
  enabled: true,
  group: "",
  savedGroup: "",
  scheduleMode: "fixed",
  intervalMinutes: "15",
  timeOfDay: "09:00",
  runAt: "",
  savedRunAt: "",
  weekdays: new Set([1, 2, 3, 4, 5]),
  projectId: "",
  threadId: "",
  savedThreadId: "",
  threadMode: "new_thread",
  workspaceMode: "worktree",
  baseRef: "",
  startFromOrigin: true,
  existingWorktreePath: "",
  modelSelection: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  followsDefaultModel: true,
  catchUpMissedRun: null,
  runCondition: runConditionDraft(null),
  delegateProviders: [],
  maxLiveRuns: liveRunLimitDraft(null),
  shared: false,
  sharedExcludedEnvironmentIds: [],
  sharedRunOn: "every",
  sharedMachineOrder: null,
  sharedWitness: null,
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

function WebhookFiltersField({
  filters,
  onChange,
}: {
  filters: ReadonlyArray<WebhookFilterDraft>;
  onChange: (filters: ReadonlyArray<WebhookFilterDraft>) => void;
}) {
  const update = (index: number, patch: Partial<WebhookFilterDraft>) =>
    onChange(filters.map((filter, at) => (at === index ? { ...filter, ...patch } : filter)));
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <Label>{t("Filters")}</Label>
          <p className="text-sm text-muted-foreground">
            {t(
              "Run only when every filter matches. Other requests are logged as filtered. Separate “is one of” values with commas; a value can't contain a comma.",
            )}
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
          {t("Add filter")}
        </Button>
      </div>
      {filters.map((filter, index) => (
        // Always stacked: the sheet stays narrow on wide windows, so a single line
        // would cut off typical paths and values. The grid wrappers size each control
        // without restyling it; a grid item stretches to its minmax(0, 1fr) track.
        <div key={filter.id} className="space-y-2 pt-1">
          <div className="flex items-center gap-2">
            <div className="grid min-w-0 flex-1 grid-cols-1">
              <Input
                aria-label={t("Filter {number} path", { number: index + 1 })}
                placeholder={"body.action"}
                value={filter.path}
                onChange={(event) => update(index, { path: event.target.value })}
              />
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("Remove filter {number}", { number: index + 1 })}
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
                <SelectTrigger
                  size="sm"
                  aria-label={t("Filter {number} test", { number: index + 1 })}
                >
                  <SelectValue>
                    {WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label}
                  </SelectValue>
                </SelectTrigger>
              </div>
              <SelectPopup>
                {WEBHOOK_FILTER_OPS.map((option) => (
                  <SelectItem key={option.op} value={option.op}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {filter.op === "exists" ? null : (
              <div className="grid min-w-0 flex-1 grid-cols-1">
                <Input
                  aria-label={t("Filter {number} value", { number: index + 1 })}
                  placeholder={filter.op === "in" ? IN_FILTER_EXAMPLE : EQUALS_FILTER_EXAMPLE}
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
    <div className="space-y-1.5">
      <Label className="flex items-baseline justify-between" htmlFor={htmlFor}>
        <span>{label}</span>
        {hint ? <span className="font-normal text-2xs text-muted-foreground">{hint}</span> : null}
      </Label>
      {children}
    </div>
  );
}

/** What the side sheet shows, taken from the URL once the task it names has loaded. */
type SheetContent =
  | {
      readonly kind: "editor";
      readonly environmentId: EnvironmentId;
      readonly task: ScheduledTask | null;
      readonly source?: EditorSource;
    }
  | {
      readonly kind: "deliveries";
      readonly environmentId: EnvironmentId;
      readonly task: ScheduledTask;
    };

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** Set on the entry the page pushed to open a sheet, so closing can go back to the page's own entry. */
    scheduledTaskSheetPushed?: boolean;
  }
}

interface OpenSheet {
  /**
   * What the URL names, newest last; the same key means the same sheet. A created task adds the
   * key of its saved URL, which replaces the one it was created under.
   */
  readonly keys: readonly string[];
  /** Distinct for every open, so a reopen within the exit animation starts a fresh form. */
  readonly id: number;
  readonly content: SheetContent;
}

export function ScheduledTasksSettings(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId?: ScheduledTaskId | undefined;
  readonly view?: ScheduledTaskSheetView | undefined;
}) {
  const { scope, environments, connectedEnvironments, environment } = useSettingsScope();
  const [failingOnly, setFailingOnly] = useState(false);
  const navigate = useNavigate({ from: "/scheduled-tasks" });
  const router = useRouter();
  // Opening pushes a history entry so Back closes the sheet.
  const openSheet = (next: Parameters<typeof withScheduledTaskSheet>[1]) => {
    void navigate({
      to: "/scheduled-tasks",
      search: (previous) => withScheduledTaskSheet(previous, next),
      state: (previous) => ({ ...previous, scheduledTaskSheetPushed: true }),
      resetScroll: false,
    });
  };
  // An entry this page pushed has the page's own entry beneath it, so closing steps back to it
  // and leaves no duplicate for Back to land on. A sheet loaded from a link has nothing beneath
  // it, so its entry is replaced.
  const closeSheet = () => {
    if (router.state.location.state.scheduledTaskSheetPushed === true) {
      router.history.back();
      return;
    }
    void navigate({
      to: "/scheduled-tasks",
      search: (previous) => withScheduledTaskSheet(previous, null),
      replace: true,
      resetScroll: false,
    });
  };
  // Points the open entry at the task a save created, so a reload or a shared link opens it.
  const showSavedTask = async (environmentId: EnvironmentId, taskId: ScheduledTaskId) => {
    setSheet((current) =>
      current === null
        ? null
        : {
            ...current,
            keys: [...current.keys, scheduledTaskSheetKey(undefined, environmentId, taskId)],
          },
    );
    await navigate({
      to: "/scheduled-tasks",
      search: (previous) => withScheduledTaskSheet(previous, { environmentId, taskId }),
      state: (previous) => previous,
      replace: true,
      resetScroll: false,
    });
  };
  const [sheet, setSheet] = useState<OpenSheet | null>(null);
  const [opened, setOpened] = useState(0);
  const folderEnvironmentIds = connectedEnvironments
    .filter(supportsSavedScheduledTaskFolders)
    .map((entry) => entry.environmentId);
  const folderKey = environmentIdsKey(folderEnvironmentIds);
  const savedFolders = useAtomValue(savedScheduledTaskFoldersAtom(folderKey)).flat();
  const folderPermissions = useAtomValue(saveScheduledTaskFolderPermissionsAtom(folderKey));
  const saveFolder = useSaveScheduledTaskFolder();
  const saveFolderIds = folderEnvironmentIds.filter((_id, index) => folderPermissions[index]);
  const createFolder = async () => {
    const name = await requestNewFolderName();
    if (name !== null) await Promise.all(saveFolderIds.map((id) => saveFolder(id, name)));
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
  const startTask = creationEnvironment ? () => openSheet({ view: "new" }) : undefined;
  const moveTargetIds = permittedEnvironments.map((entry) => entry.environmentId);
  const moveDestination = (sourceId: EnvironmentId) => moveTargetIds.find((id) => id !== sourceId);
  const openTask =
    (view: ScheduledTaskSheetView | undefined) =>
    (environmentId: EnvironmentId, task: ScheduledTask) =>
      openSheet({ environmentId, taskId: task.id, ...(view ? { view } : {}) });
  const actions: ScheduledTaskActions = {
    onEdit: openTask(undefined),
    onDuplicate: creationEnvironment ? openTask("duplicate") : undefined,
    onMove: openTask("move"),
    onDeliveries: openTask("deliveries"),
    moveTargetIds,
  };

  // The task the URL names, once it has loaded. A link to a task that is gone opens nothing; the
  // list says so.
  let candidate: SheetContent | null = null;
  if (target.view === "new") {
    if (creationEnvironment) {
      candidate = { kind: "editor", environmentId: creationEnvironment.environmentId, task: null };
    }
  } else if (linkedTask && linkedEnvironmentId !== undefined) {
    if (target.view === undefined) {
      candidate = { kind: "editor", environmentId: linkedEnvironmentId, task: linkedTask };
    } else if (target.view === "deliveries") {
      if (linkedTask.schedule.type === "webhook") {
        candidate = { kind: "deliveries", environmentId: linkedEnvironmentId, task: linkedTask };
      }
    } else if (target.view === "duplicate") {
      if (creationEnvironment) {
        candidate = {
          kind: "editor",
          environmentId: moveTargetIds.includes(linkedEnvironmentId)
            ? linkedEnvironmentId
            : creationEnvironment.environmentId,
          task: null,
          source: { kind: "duplicate", environmentId: linkedEnvironmentId, task: linkedTask },
        };
      }
    } else {
      const destination = moveDestination(linkedEnvironmentId);
      if (destination !== undefined) {
        candidate = {
          kind: "editor",
          environmentId: destination,
          task: null,
          source: { kind: "move", environmentId: linkedEnvironmentId, task: linkedTask },
        };
      }
    }
  }
  // The sheet keeps what it opened with, so a disconnect or a refreshed list cannot drop unsaved
  // edits; it closes when the URL stops naming it.
  const sheetKey =
    target.view === "new"
      ? "new"
      : target.taskId === undefined
        ? null
        : scheduledTaskSheetKey(target.view, linkedEnvironmentId, target.taskId);
  if (sheetKey === null) {
    if (sheet !== null) setSheet(null);
  } else if (!sheet?.keys.includes(sheetKey) && (candidate !== null || sheet !== null)) {
    setSheet(candidate === null ? null : { keys: [sheetKey], id: opened + 1, content: candidate });
    if (candidate !== null) setOpened(opened + 1);
  }
  return (
    <>
      <WorkspacePageHeader
        electron={isElectron}
        railGroupTabs={false}
        wrapActions
        className="border-b"
      >
        <WorkspaceBreadcrumb
          ariaLabel={t("Scheduled tasks breadcrumb")}
          className="flex min-h-(--workspace-topbar-height) items-center"
        >
          <WorkspaceBreadcrumbItem current>
            <h1>{t("Scheduled tasks")}</h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <RailGroupTabs />
        <WorkspacePageActions>
          {!failingOnly ? <ShowAllTasksIn /> : null}
          {saveFolderIds.length > 0 ? (
            <Button size="xs" variant="ghost" onClick={() => void createFolder()}>
              <FolderPlusIcon className="size-3" />
              <span className="sr-only @min-[40rem]/page-header:not-sr-only">
                {t("New folder…")}
              </span>
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" disabled={!startTask} onClick={startTask}>
            <PlusIcon className="size-3" />
            {t("New task")}
          </Button>
        </WorkspacePageActions>
      </WorkspacePageHeader>
      <SettingsPageContainer width="expanded" scopeLead={t("Showing tasks for")}>
        {scope.kind === "unavailable" ? (
          <SettingsSection title={t("Unavailable selection")}>
            <SettingsRow title={scope.message} />
          </SettingsSection>
        ) : environments.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Clock3Icon />
              </EmptyMedia>
              <EmptyTitle>{t("No environments available")}</EmptyTitle>
              <EmptyDescription>
                {t("Connect an environment to manage scheduled tasks.")}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : environments.length > 1 ? (
          <ScheduledTaskList
            environmentId={linkedEnvironmentId}
            taskId={target.taskId}
            actions={actions}
            onCreate={startTask}
            savedFolders={savedFolders}
            failingOnly={failingOnly}
            setFailingOnly={setFailingOnly}
          />
        ) : (
          <div className="space-y-8">
            {environments.map((entry) => (
              <ScheduledTaskEnvironmentSection
                key={entry.environmentId}
                environment={entry}
                taskId={linkedEnvironmentId === entry.environmentId ? target.taskId : undefined}
                actions={actions}
                onCreate={startTask}
                savedFolders={savedFolders}
                failingOnly={failingOnly}
                setFailingOnly={setFailingOnly}
              />
            ))}
          </div>
        )}
        {!failingOnly ? <LinkedMachineTaskSections /> : null}
      </SettingsPageContainer>
      <ScheduledTaskSheet sheet={sheet} onClose={closeSheet} onSavedTask={showSavedTask} />
    </>
  );
}

function scheduledTaskSheetKey(
  view: ScheduledTaskSheetView | undefined,
  environmentId: EnvironmentId | undefined,
  taskId: ScheduledTaskId,
) {
  return `${view ?? "edit"}:${environmentId}:${taskId}`;
}

function supportsSavedScheduledTaskFolders(environment: EnvironmentPresentation) {
  return (
    supportsScheduledTaskGroups(environment) &&
    environment.serverConfig?.environment.capabilities.threadFolders === true
  );
}

const savedScheduledTaskFoldersAtom = environmentAtomList(
  "web-scheduled-task-saved-folders",
  threadEnvironment.savedFoldersAtom,
);

const saveScheduledTaskFolderPermissionsAtom = environmentAtomList(
  "web-scheduled-task-save-folder-permissions",
  threadEnvironment.saveFolders.permissionAtom,
);

const scheduledTaskCreatePermissionsAtom = environmentAtomList(
  "web-scheduled-task-create-permissions",
  serverEnvironment.upsertScheduledTask.permissionAtom,
);

const scheduledTaskPlacementPermissionsAtom = environmentAtomList(
  "web-scheduled-task-placement-permissions",
  serverEnvironment.setScheduledTaskPlacement.permissionAtom,
);

/** Moves every task listed on this page, so the choice reaches exactly what the user sees. */
function ShowAllTasksIn() {
  const { scope, environments } = useSettingsScope();
  const setPlacement = useSetScheduledTaskPlacement();
  const connectedIds = environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig !== null
      ? [environment.environmentId]
      : [],
  );
  const key = environmentIdsKey(connectedIds);
  const queries = useAtomValue(scheduledTasksListAtom(key));
  const permissions = useAtomValue(scheduledTaskPlacementPermissionsAtom(key));
  const movable = (placement: ScheduledTaskPlacement | null) =>
    connectedIds.flatMap((environmentId, index) => {
      if (!permissions[index]) return [];
      const tasks = (AsyncResult.getOrElse(queries[index]!, () => null)?.tasks ?? []).filter(
        (task) =>
          supportsScheduledTaskPlacement(task) &&
          matchesScheduledTaskScope(scope, environmentId, task.projectId) &&
          resolveScheduledTaskPlacement(task) !== placement,
      );
      return tasks.length > 0 ? [{ environmentId, tasks }] : [];
    });
  const choose = async (placement: ScheduledTaskPlacement, label: string) => {
    const groups = movable(placement);
    const count = groups.reduce((total, group) => total + group.tasks.length, 0);
    const message = tn(
      count,
      "Show {count} task in {label}?\nEach task you can see on this page moves. You can change any task again from its menu.",
      "Show {count} tasks in {label}?\nEach task you can see on this page moves. You can change any task again from its menu.",
      { label },
    );
    if (!((await requestConfirmDialog(message)) ?? window.confirm(message))) return;
    await Promise.all(
      groups.map((group) => setPlacement(group.environmentId, group.tasks, placement)),
    );
  };
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="xs" variant="ghost" disabled={movable(null).length === 0} />}
      >
        {t("Show all in")}
        <ChevronDownIcon className="size-3" />
      </MenuTrigger>
      <MenuPopup align="end">
        {scheduledTaskPlacementOptions().map((option) => (
          <MenuItem
            key={option.value}
            disabled={movable(option.value).length === 0}
            onClick={() => void choose(option.value, option.label)}
          >
            {option.label}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/**
 * Machines the connected ones link to that this app can't read live, with the tasks each last
 * reported. Read-only: changing a task needs a connection to its machine.
 */
function LinkedMachineTaskSections() {
  const { scope } = useSettingsScope();
  const { environments } = useEnvironments();
  const linked = useLinkedMachineTasks().filter(
    ({ machine }) =>
      scope.kind === "all" ||
      (scope.kind === "environment" && scope.environmentIds.includes(machine.environmentId)),
  );
  if (linked.length === 0) return null;
  return (
    <SettingsSection title={t("Linked machines")}>
      {linked.map(({ machine, via }) => (
        <LinkedMachineSection
          key={machine.environmentId}
          machine={machine}
          via={environments.find((entry) => entry.environmentId === via)?.label ?? via}
        />
      ))}
    </SettingsSection>
  );
}

function LinkedMachineSection({
  machine,
  via,
}: {
  readonly machine: LinkedScheduledTaskMachine;
  readonly via: string;
}) {
  // Present when this app has the machine saved but cannot reach it now.
  const environment = useEnvironment(machine.environmentId);
  const kind = resolveEnvironmentMachineKind(environment?.serverConfig ?? null);
  const offline = machine.error !== null;
  return (
    <div className="divide-y divide-border/50">
      <EnvironmentRow
        kind={kind}
        label={machine.label}
        dimmed={offline}
        subtitle={
          <>
            <span className="block">
              {t("Read-only: the tasks it last reported to {machine}.", { machine: via })}
            </span>
            {offline ? <span className="block break-words">{machine.error}</span> : null}
          </>
        }
      >
        <ConnectionStatusDot
          dotClassName={connectionPhaseDotClassName(offline ? "offline" : "connected")}
          tooltipText={offline ? t("Offline") : t("Online")}
        />
        <span className="text-xs text-muted-foreground">
          {!offline
            ? tx("Online · checked {when}", {
                when: <ScheduledRelativeLabel value={machine.checkedAt} />,
              })
            : machine.seenAt !== null
              ? tx("Offline · last seen {when}", {
                  when: <ScheduledRelativeLabel value={machine.seenAt} />,
                })
              : t("Offline · not reached yet")}
        </span>
        {environment === null ? (
          <Button size="xs" variant="outline" render={<Link to="/settings/connections" />}>
            {t("Add environment")}
          </Button>
        ) : null}
      </EnvironmentRow>
      {machine.tasks.length === 0 ? (
        <SettingsRow title={t("No scheduled tasks")} />
      ) : (
        machine.tasks.map((task) => (
          <LinkedScheduledTaskRow
            key={task.id}
            kind={kind}
            machine={machine.label}
            task={task}
            offline={offline}
            snapshotAt={machine.seenAt}
          />
        ))
      )}
    </div>
  );
}

/** A task as its machine last reported it. Nothing here changes it. */
function LinkedScheduledTaskRow({
  kind,
  machine,
  task,
  offline,
  snapshotAt,
}: {
  readonly kind: EnvironmentMachineKind;
  readonly machine: string;
  readonly task: LinkedScheduledTask;
  readonly offline: boolean;
  readonly snapshotAt: LinkedScheduledTaskMachine["seenAt"];
}) {
  const schedule = scheduleLabel(task.schedule);
  const project = linkedProjectName(task.projectTitle);
  return (
    <SettingsRow
      title={task.title}
      description={<span className="line-clamp-2">{scheduledTaskPreview(task)}</span>}
      status={
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex min-w-0 max-w-full items-center gap-2">
            <TaskMachineLabel kind={kind} label={machine} />
            {project !== null ? <TaskProjectLabel name={project} /> : null}
          </span>
          <span>
            {/* An offline machine runs nothing, so its reported next run would mislead. */}
            {offline || !task.enabled
              ? schedule
              : tx("{schedule} · {status}", { schedule, status: <TaskNextRun task={task} /> })}
          </span>
          <TaskHealth tasks={[{ ...task, snapshotAt }]} />
          <RunStatusBadge task={task} />
          {task.lastRunAt !== null && task.lastRunStatus !== "running" ? (
            <span>
              {tx("Last run {when}", { when: <ScheduledRelativeLabel value={task.lastRunAt} /> })}
            </span>
          ) : null}
          <TaskNoWorkSkip task={task} />
          <TaskFailingCheck task={task} />
        </div>
      }
      control={
        <Switch
          checked={task.enabled}
          disabled
          aria-label={t("Enable {name}", { name: task.title })}
        />
      }
    />
  );
}

function WebhookEndpointField({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
}) {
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
    return <p className="text-sm text-muted-foreground">{t("The URL appears after you save.")}</p>;
  }
  const { address: url, copyable, note } = webhookAddress(endpoint, httpBaseUrl);
  const rotateUrl = async () => {
    const confirmed =
      (await requestConfirmDialog(t("Rotate this webhook URL?\nThe current URL stops working."), {
        variant: "destructive",
      })) ?? window.confirm(t("Rotate this webhook URL? The current URL stops working."));
    if (!confirmed) return;
    setRotating(true);
    const result = await rotate({ environmentId, input: { id: task.id } });
    setRotating(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Could not rotate webhook URL"),
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Input
          readOnly
          aria-label={t("Webhook URL")}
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
          {isCopied ? t("Copied") : t("Copy")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          type="button"
          disabled={rotating || !canRotate}
          onClick={() => void rotateUrl()}
        >
          {t("Rotate")}
        </Button>
      </div>
      {note !== null ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      {endpoint.url !== null ? <WebhookDeliveryMode environmentId={environmentId} /> : null}
    </div>
  );
}

function WebhookDeliveryMode({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const cloudLink = usePrimaryCloudLinkState();
  if (cloudLink.target?.environmentId !== environmentId || cloudLink.data === null) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {cloudLink.data.holdWebhooksWhileOffline
        ? t("Held for up to 24 hours while this environment is offline.")
        : t("Forwarded live. Requests fail while this environment is offline.")}{" "}
      <Link to="/settings/connections" className="underline underline-offset-2">
        {t("Change in Machines & access")}
      </Link>
    </p>
  );
}

function ScheduledTaskSheet({
  sheet,
  onClose,
  onSavedTask,
}: {
  readonly sheet: OpenSheet | null;
  readonly onClose: () => void;
  /** Replaces the sheet's history entry with the editor of the task a save created. */
  readonly onSavedTask: (environmentId: EnvironmentId, taskId: ScheduledTaskId) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [edited, setEdited] = useState(false);
  // A new webhook task's URL only exists once saved, so the form reopens on it.
  const [created, setCreated] = useState<{
    readonly environmentId: EnvironmentId;
    readonly task: ScheduledTask;
  } | null>(null);
  // The latest stored version, loaded after another client changed the task under the form.
  const [reloaded, setReloaded] = useState<{
    readonly task: ScheduledTask;
    readonly count: number;
  } | null>(null);
  const [openedId, setOpenedId] = useState<number | null>(null);
  if (sheet !== null && sheet.id !== openedId) {
    setOpenedId(sheet.id);
    setSaving(false);
    setEdited(false);
    setCreated(null);
    setReloaded(null);
  }
  const content = sheet?.content;
  const openId = sheet?.id ?? null;
  // A save or a confirmation can finish after its sheet is gone, even after another one opened.
  // What it started belongs to its own open, so it must not act on the current one.
  const currentOpenId = useRef<number | null>(null);
  // Set by the sheet's own close or retarget, which the leave guard below must let through.
  const leaving = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refs read by callbacks that outlive their render; they must name the open that is on screen
  useEffect(() => {
    currentOpenId.current = openId;
    leaving.current = false;
    // Once the page is gone, a save that finishes later must not navigate back to it.
    return () => {
      currentOpenId.current = null;
    };
  }, [openId]);
  const closeSheet = () => {
    if (currentOpenId.current !== openId) return;
    leaving.current = true;
    onClose();
  };
  const changeSaving = (next: boolean) => {
    if (currentOpenId.current === openId) setSaving(next);
  };
  const showCreated = async (environmentId: EnvironmentId, task: ScheduledTask) => {
    if (currentOpenId.current !== openId) return;
    setEdited(false);
    setCreated({ environmentId, task });
    leaving.current = true;
    try {
      await onSavedTask(environmentId, task.id);
    } catch (error) {
      leaving.current = false;
      throw error;
    }
    leaving.current = false;
  };
  const confirmDiscard = async () =>
    (await requestConfirmDialog(t("Discard changes?\nYour unsaved changes will be lost."), {
      variant: "destructive",
    })) ?? window.confirm(t("Discard changes? Your unsaved changes will be lost."));
  const requestClose = async () => {
    if (saving) return;
    if (!edited || (await confirmDiscard())) closeSheet();
  };
  // Back, Forward and links leave the sheet too, so they ask like Escape and Cancel do.
  useBlocker({
    shouldBlockFn: async () =>
      sheet !== null && edited && !leaving.current && !(await confirmDiscard()),
    enableBeforeUnload: () => sheet !== null && edited && !leaving.current,
  });
  return (
    <Sheet
      open={sheet !== null}
      // A stray click outside would drop a long prompt; Escape and Cancel ask first.
      disablePointerDismissal={content?.kind === "editor"}
      onOpenChange={(open) => {
        if (!open) void requestClose();
      }}
    >
      {/* The form owns the draft so a keystroke re-renders it, not the sheet chrome. */}
      <SheetPopup className="max-w-2xl">
        {content?.kind === "editor" ? (
          <ScheduledTaskEditorForm
            key={`${sheet?.id}:${created?.task.id ?? ""}:${reloaded?.count ?? 0}`}
            initialEnvironmentId={created?.environmentId ?? content.environmentId}
            task={reloaded?.task ?? created?.task ?? content.task}
            source={created === null && content.task === null ? content.source : undefined}
            justCreated={created !== null}
            saving={saving}
            onSavingChange={changeSaving}
            onEdited={() => setEdited(true)}
            onReload={(latest) => {
              setEdited(false);
              setReloaded((previous) => ({ task: latest, count: (previous?.count ?? 0) + 1 }));
            }}
            onClose={closeSheet}
            onCreatedWebhook={showCreated}
          />
        ) : content?.kind === "deliveries" ? (
          <WebhookDeliveries environmentId={content.environmentId} task={content.task} />
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, Message> = {
  new_thread: msg("New thread each run"),
  continue: msg("One thread, continuing the conversation"),
  fresh_session: msg("One thread, fresh session each run"),
};

function useScheduledTaskThread(environmentId: EnvironmentId, threadId: ThreadId | null) {
  const ref = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const shell = useThreadShell(ref);
  // The shell can omit older settled threads; their family read still carries the row.
  const family = useEnvironmentQuery(
    ref !== null && shell === null ? threadFamilies.familyAtom(environmentId, ref.threadId) : null,
  );
  return shell ?? family.data?.threads.find((row) => row.id === threadId) ?? null;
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
  readonly onSelect: (thread: { id: ThreadId; projectId: ProjectId } | null) => void;
  /** Absent on servers that predate thread modes. */
  readonly onThreadModeChange: ((mode: ScheduledTaskThreadMode) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const thread = useScheduledTaskThread(environmentId, threadId);
  const currentLabel =
    ref !== null
      ? thread?.title.trim() || t("Thread {id}", { id: ref.threadId })
      : threadMode === "new_thread"
        ? t("New thread each run")
        : t("Started by the first run");
  const shells = useVisibleThreadShells(open);
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch(open && projectId ? [environmentId] : [], query, {
    titlesOnly: true,
    projectIds: [projectId as ProjectId],
  });
  const threads = scheduledTaskDestinationThreads(shells, {
    environmentId,
    projectId,
    currentThreadId: threadId,
    query,
  });
  const search = query.trim().toLocaleLowerCase();
  const items: ReadonlyArray<string> = [
    ...(search ? [] : [NEW_THREAD_DESTINATION]),
    ...(threadId !== null && currentLabel.toLocaleLowerCase().includes(search) ? [threadId] : []),
    ...threads.map((row) => row.id),
  ];
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  const detail =
    threadMode === "new_thread"
      ? t("Each run starts a new thread with the workspace and model below.")
      : ref === null
        ? threadMode === "continue"
          ? t(
              "The first run starts a thread with the workspace and model below. Later runs continue that conversation.",
            )
          : t(
              "The first run starts a thread with the workspace and model below. Later runs post there, each in a fresh session without earlier runs' context.",
            )
        : threadMode === "continue"
          ? t("Each run continues this conversation, in its workspace and with its current model.")
          : t("Each run starts a fresh session in this thread, without earlier runs' context.");
  return (
    <Field label={t("Destination")} htmlFor="scheduled-task-destination">
      {onThreadModeChange ? (
        <Select
          value={threadMode}
          onValueChange={(value) => onThreadModeChange(value as ScheduledTaskThreadMode)}
        >
          <SelectTrigger size="sm" id="scheduled-task-destination">
            <SelectValue>{t(THREAD_MODE_LABELS[threadMode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {(Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map((mode) => (
              <SelectItem key={mode} value={mode}>
                {t(THREAD_MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      {!onThreadModeChange || threadMode !== "new_thread" ? (
        <Combobox
          items={items}
          filteredItems={items}
          filter={null}
          autoHighlight
          open={open && !disabled}
          onOpenChange={handleOpenChange}
          value={threadId ?? (threadMode === "new_thread" ? NEW_THREAD_DESTINATION : null)}
          onValueChange={(value) => {
            if (value === NEW_THREAD_DESTINATION) {
              onSelect(null);
              handleOpenChange(false);
              return;
            }
            const picked = threads.find((row) => row.id === value);
            if (picked) onSelect(picked);
            handleOpenChange(false);
          }}
        >
          <ComboboxTrigger
            id={
              onThreadModeChange
                ? "scheduled-task-destination-thread"
                : "scheduled-task-destination"
            }
            aria-label={onThreadModeChange ? t("Destination thread") : undefined}
            disabled={disabled}
            render={<Button variant="outline" size="sm" />}
            className="w-full justify-between"
          >
            <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-left">{currentLabel}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </ComboboxTrigger>
          <ComboboxPopup align="start" side="bottom" className="w-80">
            <ComboboxSearchInput
              aria-label={t("Search threads")}
              placeholder={t("Search all threads...")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <ComboboxEmpty>{t("No threads found.")}</ComboboxEmpty>
            <ComboboxList scrollAreaClassName="max-h-72">
              {items.map((value, index) => (
                <ComboboxItem key={value} index={index} value={value}>
                  <span className="block truncate">
                    {value === NEW_THREAD_DESTINATION
                      ? t("New thread each run")
                      : value === threadId
                        ? currentLabel
                        : threads.find((row) => row.id === value)?.title || t("Untitled thread")}
                  </span>
                </ComboboxItem>
              ))}
            </ComboboxList>
          </ComboboxPopup>
        </Combobox>
      ) : null}
      <div className="space-y-1 text-sm">
        <p className="text-muted-foreground">{detail}</p>
        {threadMode !== "new_thread" ? (
          <p className="text-muted-foreground">
            {t("Deleting the thread also deletes this task.")}
          </p>
        ) : null}
      </div>
    </Field>
  );
}

function ScheduledTaskEditorForm({
  initialEnvironmentId,
  task,
  source,
  justCreated,
  saving,
  onSavingChange: setSaving,
  onEdited,
  onReload,
  onClose,
  onCreatedWebhook,
}: {
  readonly initialEnvironmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly source: EditorSource | undefined;
  /** The save answered with this task, which the live list may not include yet. */
  readonly justCreated: boolean;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  /** Every draft change comes from the user, so the first one marks the form as edited. */
  readonly onEdited: () => void;
  /** Starts the form over from the stored task, dropping the draft. */
  readonly onReload: (latest: ScheduledTask) => void;
  readonly onClose: () => void;
  readonly onCreatedWebhook: (environmentId: EnvironmentId, task: ScheduledTask) => Promise<void>;
}) {
  const { scope, connectedEnvironments } = useSettingsScope();
  const [environmentId, setEnvironmentId] = useState(initialEnvironmentId);
  const environment = useEnvironment(environmentId);
  const moving = source?.kind === "move";
  const sourceLabel = useEnvironment(source?.environmentId ?? initialEnvironmentId)?.label;
  // A move never lands back where it started.
  const targetEnvironments = connectedEnvironments.filter(
    (entry) => !moving || entry.environmentId !== source.environmentId,
  );
  // Older servers reject one-time schedules, so offer Once only where it can save.
  const offersOnce =
    environment?.serverConfig?.environment.capabilities.oneTimeSchedules === true ||
    task?.schedule.type === "once";
  const offersThreadModes =
    environment?.serverConfig?.environment.capabilities.scheduledTaskThreadModes === true;
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  const allProjects = useProjects();
  const projectsOn = (id: EnvironmentId) =>
    allProjects.filter(
      (project) => project.environmentId === id && matchesScheduledTaskScope(scope, id, project.id),
    );
  const scopedProjects = projectsOn(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "scheduled task upsert",
  });
  const deleteSource = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });
  const readTasks = useAtomCommand(serverEnvironment.readScheduledTasks, {
    label: "scheduled task read",
  });
  const webhookDenial = managedCapabilityDenial(useManagedPolicy(environmentId), "webhookTasks");
  const projectOnTarget = (
    from: (typeof allProjects)[number] | undefined,
    candidates: typeof allProjects,
  ) =>
    (from ? matchingProjectId(from, candidates) : "") ||
    defaultScheduledTaskProjectId(candidates, scope);
  const [draft, setDraftState] = useState<DraftState>(() => {
    if (task) return taskToDraft(task);
    if (!source) {
      return { ...EMPTY_DRAFT, projectId: defaultScheduledTaskProjectId(scopedProjects, scope) };
    }
    const copy = copyTaskDraft(
      source.task,
      source.kind === "duplicate"
        ? t("{name} (copy)", { name: source.task.title })
        : source.task.title,
    );
    if (source.environmentId === initialEnvironmentId) return copy;
    // Projects and threads are per machine; the run settings carry over.
    return {
      ...copy,
      threadId: "",
      projectId: projectOnTarget(
        allProjects.find(
          (project) =>
            project.environmentId === source.environmentId && project.id === source.task.projectId,
        ),
        scopedProjects,
      ),
    };
  });
  const setDraft: typeof setDraftState = (update) => {
    onEdited();
    setDraftState(update);
  };
  // Pinned first. The chosen project stays listed after it is archived.
  const projects = scopedProjects
    .filter(
      (project) =>
        project.archivedAt == null ||
        project.id === draft.projectId ||
        project.id === task?.projectId,
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
  const submissionPending = useRef(false);
  // Another client saved the task after this form loaded it; the draft stays until the user reloads.
  const [conflicted, setConflicted] = useState(false);
  const listedTask = tasksQuery.data?.tasks.find((entry) => entry.id === draft.editingId) ?? null;
  // Until the live list catches up with a save, the task it answered with stands in for it.
  const [awaitingList, setAwaitingList] = useState(justCreated);
  if (awaitingList && listedTask !== null) setAwaitingList(false);
  const editingTaskMissing =
    draft.editingId !== null && tasksQuery.data !== null && listedTask === null && !awaitingList;
  const runAtZone = scheduleTimeZoneLabel(tasksQuery.data?.timeZone);
  const liveTask = tasksQuery.data ? (listedTask ?? (awaitingList ? task : null)) : task;
  const selectedProjectId = draft.projectId || projects[0]?.id || "";
  const selectedProject = projects.find((project) => project.id === selectedProjectId);
  const automaticBaseRef = draft.workspaceMode === "worktree" && !draft.baseRef.trim();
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

  const inheritedDefaultModel = useInheritedDefaultModelSelection(
    environmentId,
    selectedProject?.id ?? null,
  );
  const firstInstance = instanceEntries[0];
  const draftSelection = draft.modelSelection;
  const defaultSelection = scheduledTaskDefaultModel(
    settings,
    selectedProject ?? null,
    instanceEntries,
    inheritedDefaultModel,
  );
  // A task bound to a thread runs that thread's model, so the default does not apply to it.
  const offersShared = supportsSharedScheduledTasks(environment);
  const sharing = offersShared && draft.shared;
  const sharedMachines = connectedEnvironments.filter(supportsSharedScheduledTasks);
  const sharedMachineIds = sharedMachines.map((entry) => entry.environmentId);
  const sharedSnapshots = useAtomValue(
    sharedScheduledTaskSnapshotsAtom(environmentIdsKey(sharedMachineIds)),
  );
  const editedShared = (liveTask ?? task)?.shared;
  const sharedProject = sharedProjectReference({
    editedShared,
    editedProjectId: (liveTask ?? task)?.projectId,
    project: selectedProject,
  });
  const storedMachineOrder =
    sharedProject === null ? null : newestProjectMachineOrder(sharedSnapshots, sharedProject);
  const machineOrder = visibleMachineOrder(
    draft.sharedMachineOrder ??
      seedMachineOrder(storedMachineOrder, sharedMachineIds, environmentId),
    sharedMachineIds,
  );
  const machineWitness =
    draft.sharedWitness === null
      ? scheduledTaskMachineOrderWitness(storedMachineOrder)
      : draft.sharedWitness === "none"
        ? null
        : draft.sharedWitness;
  // A witness ranked anywhere, or left out of the task, is still asked for its vote.
  const witnessChoices =
    machineWitness === null || machineOrder.includes(machineWitness)
      ? machineOrder
      : [...machineOrder, machineWitness];
  const editorNowMs = useNowMinuteMs();
  const editorLinkWarnings = oneMachineLinkWarnings(
    sharedSnapshots,
    effectiveOneMachineOrder(machineOrder, draft.sharedExcludedEnvironmentIds, sharedMachineIds),
    editorNowMs,
    machineWitness,
  ).map((warning) =>
    describeOneMachineLinkWarning(
      warning,
      (id) => sharedMachines.find((entry) => entry.environmentId === id)?.label ?? id,
    ),
  );
  const offersDefaultModel =
    environment?.serverConfig?.environment.capabilities.scheduledTaskDefaultModel === true &&
    (sharing || !draft.threadId);
  const followsDefaultModel = offersDefaultModel && draft.followsDefaultModel;
  const offersCatchUp =
    environment?.serverConfig?.environment.capabilities.scheduledTaskRunHistory === true;
  // Null until the target's config arrives: a missing config says nothing about its version.
  const targetCapabilities = environment?.serverConfig?.environment.capabilities ?? null;
  const targetSupportsRunConditions =
    targetCapabilities === null ? null : targetCapabilities.scheduledTaskRunConditions === true;
  const offersRunCondition =
    targetSupportsRunConditions === true && draft.scheduleMode !== "webhook";
  const runConditionLost = runConditionLostOnTarget({ targetSupportsRunConditions, draft });
  const supportsPromptFiles =
    targetCapabilities === null ? null : targetCapabilities.scheduledTaskPromptFiles === true;
  const supportsDescriptions =
    targetCapabilities === null ? null : targetCapabilities.scheduledTaskDescriptions === true;
  const offersWitness = targetCapabilities?.scheduledTaskMachineWitness === true;
  const descriptionField = scheduledTaskDescriptionField({
    supported: supportsDescriptions,
    description: draft.description,
    savedDescription: draft.savedDescription,
  });
  const offersDelegateProviders =
    environment?.serverConfig?.environment.capabilities.scheduledTaskDelegateProviders === true;
  const delegateProviderChoices = [
    ...new Set([...providers.map((provider) => provider.driver), ...draft.delegateProviders]),
  ];
  const offersLiveRuns = offersLiveRunLimit({
    supported:
      environment?.serverConfig?.environment.capabilities.scheduledTaskMaxLiveRuns === true,
    startsNewChat: sharing || !draft.threadId,
    repeats: draft.scheduleMode === "fixed" || draft.scheduleMode === "interval",
  });
  const promptSource = effectivePromptSource({ supportsPromptFiles, draft });
  const promptFileLost = promptFileLostOnTarget({
    supportsPromptFiles,
    isWebhook: draft.scheduleMode === "webhook",
    draft,
  });
  const promptFileRead = promptFileReadFor(draft);
  const offersGroups = supportsScheduledTaskGroups(environment) === true;
  const groupQueries = useAtomValue(
    scheduledTasksListAtom(
      environmentIdsKey(connectedEnvironments.map((entry) => entry.environmentId)),
    ),
  );
  const savedFolders = useAtomValue(
    savedScheduledTaskFoldersAtom(
      environmentIdsKey(
        connectedEnvironments
          .filter(supportsSavedScheduledTaskFolders)
          .map((entry) => entry.environmentId),
      ),
    ),
  );
  const groupSuggestions = scheduledTaskGroupLabels([
    ...savedFolders.flat(),
    ...groupQueries.flatMap(
      (query) => AsyncResult.getOrElse(query, () => null)?.tasks.map((entry) => entry.group) ?? [],
    ),
  ]);
  const catchUpMissedRun =
    draft.catchUpMissedRun ??
    defaultCatchUpMissedRun({
      type: "fixed_time",
      timeOfDay: draft.timeOfDay || "09:00",
      weekdays: [...draft.weekdays],
    });
  const ownSelection =
    draftSelection &&
    (draftSelection.quotaAwareAuto === true ||
      instanceEntries.some(
        (entry) => entry.instanceId === draftSelection.instanceId && entry.enabled,
      ))
      ? draftSelection
      : defaultSelection;
  const activeSelection = followsDefaultModel ? defaultSelection : ownSelection;
  const autoPick =
    targetCapabilities?.quotaAwareAuto === true
      ? autoModePick({ settings, accounts: providers, projectId: selectedProject?.id ?? null })
      : null;
  const activeInstanceId =
    activeSelection?.instanceId ?? firstInstance?.instanceId ?? ("" as ProviderInstanceId);
  const activeModel = activeSelection?.model ?? "";
  const boundThread = useScheduledTaskThread(
    environmentId,
    draft.threadId ? (draft.threadId as ThreadId) : null,
  );
  // Bound runs use the thread's current model, so the locked picker shows that one.
  const shownSelection = draft.threadId
    ? (boundThread?.modelSelection ?? null)
    : { instanceId: activeInstanceId, model: activeModel };
  const shownInstanceId = shownSelection?.instanceId ?? activeInstanceId;
  const shownModel = shownSelection?.model ?? "";
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === activeInstanceId);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    shownInstanceId,
    shownModel,
  );

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description:
          error instanceof Error ? (thrownErrorMessage(error) ?? error.message) : String(error),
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
      // An upsert is shaped by what the target stores, so it waits for the target's config.
      supportsPromptFiles === null ||
      tasksQuery.data === null ||
      automaticBaseRefLoading
    )
      return;
    const selection = activeSelection;
    const missing = [
      { missing: !draft.title.trim(), label: "name", fieldId: "scheduled-task-title" },
      {
        missing: !projects.some((project) => project.id === selectedProjectId),
        label: "project",
        fieldId: "scheduled-task-project",
      },
      promptSource === "file"
        ? {
            missing: !draft.promptFile.trim(),
            label: "promptFile",
            fieldId: "scheduled-task-prompt-file",
          }
        : { missing: !draft.prompt.trim(), label: "prompt", fieldId: "scheduled-task-prompt" },
      { missing: selection === null, label: "model", fieldId: null },
    ].filter((field) => field.missing);
    if (missing.length > 0 || selection === null) {
      const missingNames = new Set(missing.map((field) => field.label));
      const fieldName = (name: string) => missingNames.has(name);
      const parts = [
        fieldName("name") ? t("a name") : null,
        fieldName("project") ? t("a project") : null,
        fieldName("prompt") ? t("a prompt") : null,
        fieldName("promptFile") ? t("a prompt file") : null,
        fieldName("model") ? t("a model") : null,
      ].filter((part) => part !== null);
      reportFailure(
        t("Scheduled task is incomplete"),
        t("Add {fields}.", {
          fields: new Intl.ListFormat(getFormattingLocale(), {
            style: "long",
            type: "conjunction",
          }).format(parts),
        }),
      );
      const firstFieldId = missing.find((field) => field.fieldId !== null)?.fieldId;
      if (firstFieldId) document.getElementById(firstFieldId)?.focus();
      return;
    }
    if (promptSource === "file") {
      const problem = promptFileDraftProblem({
        promptFile: draft.promptFile,
        isWebhook: draft.scheduleMode === "webhook",
      });
      if (problem !== undefined) {
        reportFailure(t("Invalid prompt file"), problem);
        document.getElementById("scheduled-task-prompt-file")?.focus();
        return;
      }
    }
    const parsedFilters = parseWebhookFilterDrafts(draft.filters);
    if (draft.scheduleMode === "webhook" && "error" in parsedFilters) {
      reportFailure(t("Invalid filter"), parsedFilters.error);
      return;
    }
    const schedule = scheduleFromDraft(draft);
    if (schedule === null) {
      for (const error of scheduleDraftErrors(draft)) reportFailure(error.title, error.description);
      return;
    }
    if (
      schedule.type === "webhook" &&
      schedule.signature &&
      ((!("scheme" in schedule.signature) && !schedule.signature.header) ||
        (!schedule.signature.secret &&
          !(liveTask?.schedule.type === "webhook" && liveTask.webhook?.hasSecret)))
    ) {
      reportFailure(t("Signing secret is required"), t("Enter the signature header and secret."));
      return;
    }
    if (
      schedule.type === "interval" &&
      (!Number.isSafeInteger(schedule.everyMs) || schedule.everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS)
    ) {
      reportFailure(t("Invalid interval"), t("Enter an interval of at least one minute."));
      return;
    }
    if (schedule.type === "once" && !offersOnce) {
      reportFailure(
        t("Once is not available here"),
        t(
          "This environment runs an older T3.CodeShip. Update it to schedule a one-time task, or pick another schedule.",
        ),
      );
      return;
    }
    if (draft.workspaceMode === "existing_worktree" && !draft.existingWorktreePath.trim()) {
      reportFailure(t("Checkout path is required"), t("Enter the path of the checkout to run in."));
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
    if (runConditionLost) {
      reportFailure(
        t("Check would be dropped"),
        t("{machine} cannot run checks. Remove the check or pick another machine.", {
          machine: environment?.label ?? environmentId,
        }),
      );
      return;
    }
    if (promptFileLost) {
      reportFailure(
        t("Prompt file would be dropped"),
        t(
          "{machine} cannot read prompts from files. Use the text instead or pick another machine.",
          { machine: environment?.label ?? environmentId },
        ),
      );
      return;
    }
    if (descriptionField === null) {
      reportFailure(
        t("Description could not be saved"),
        scheduledTaskDescriptionUnsupported(environment?.label ?? environmentId),
      );
      return;
    }
    const maxLiveRuns = offersLiveRuns ? liveRunLimitInput(draft.maxLiveRuns) : undefined;
    if (offersLiveRuns && maxLiveRuns === undefined) {
      reportFailure(t("Invalid live-run limit"), liveRunLimitInvalidText());
      document.getElementById("scheduled-task-live-runs")?.focus();
      return;
    }
    const runCondition = offersRunCondition ? runConditionInput(draft.runCondition) : undefined;
    if (offersRunCondition && runCondition === undefined) {
      reportFailure(t("Invalid check"), runConditionInvalidText());
      document.getElementById("scheduled-task-check-command")?.focus();
      return;
    }
    // Until the project resolves there is no stored order to keep, so a witness can't go with it.
    const witnessChosen = offersWitness && sharedProject !== null && draft.sharedWitness !== null;
    const savedMachineOrder =
      draft.sharedMachineOrder === null && sharedProject === null
        ? undefined
        : machineOrderToSave({
            visible: machineOrder,
            edited: draft.sharedMachineOrder,
            stored: storedMachineOrder?.order ?? null,
            witness: witnessChosen ? machineWitness : null,
          });
    const input: ScheduledTaskUpsertInput = {
      ...(draft.editingId
        ? {
            id: draft.editingId as ScheduledTaskId,
            requireExisting: true,
            // A server that counts no revisions leaves it undefined: nothing to check against.
            ...(task?.revision === undefined ? {} : { expectedRevision: task.revision }),
          }
        : {}),
      title: draft.title.trim(),
      ...descriptionField,
      ...promptUpsertFields({ supportsPromptFiles, draft }),
      enabled: draft.enabled,
      ...scheduledTaskGroupUpsertField({
        supported: offersGroups,
        group: draft.group,
        hadGroup: draft.savedGroup.trim() !== "",
      }),
      schedule,
      projectId: selectedProjectId as ProjectId,
      threadId: draft.threadId && !sharing ? (draft.threadId as ThreadId) : null,
      ...(draft.threadId === "" && draft.savedThreadId !== "" ? { unbindThread: true } : {}),
      ...(offersThreadModes && !sharing ? { threadMode: draft.threadMode } : {}),
      workspaceStrategy,
      modelSelection: selection,
      ...(offersDefaultModel ? { followsDefaultModel } : {}),
      // Untouched on a new task, the server applies the schedule's default.
      ...(offersCatchUp && draft.scheduleMode === "fixed" && draft.catchUpMissedRun !== null
        ? { catchUpMissedRun: draft.catchUpMissedRun }
        : {}),
      ...(runCondition === undefined ? {} : { runCondition }),
      ...(offersDelegateProviders ? { delegateProviders: draft.delegateProviders } : {}),
      ...(maxLiveRuns === undefined ? {} : { maxLiveRuns }),
      // Tasks have no mode picker; a mode above the administrator's ceiling would fail every run.
      runtimeMode:
        clampManagedRuntimeMode(environment?.serverConfig?.managedPolicy, draft.runtimeMode) ??
        draft.runtimeMode,
      interactionMode: draft.interactionMode,
      ...(source?.task.placement === undefined ? {} : { placement: source.task.placement }),
      creationSource: "web",
      ...sharedUpsertField({
        supported: offersShared,
        shared: draft.shared,
        wasShared: (liveTask ?? task)?.shared != null,
        excludedEnvironmentIds: draft.sharedExcludedEnvironmentIds,
        runOn: draft.sharedRunOn,
        ...(savedMachineOrder === undefined ? {} : { machineOrder: savedMachineOrder }),
        ...(witnessChosen ? { witnessEnvironmentId: machineWitness } : {}),
      }),
    };
    // Lock before React renders, and keep successful creates locked until the form closes.
    submissionPending.current = true;
    setConflicted(false);
    setSaving(true);
    const result = await upsertTask({ environmentId, input });
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        if (isScheduledTaskRevisionConflict(error)) {
          setConflicted(true);
        } else {
          reportFailure(t("Could not save scheduled task"), error);
        }
      }
      return;
    }
    if (moving) {
      await finishMove(result.value.task);
      return;
    }
    if (task === null && result.value.task.schedule.type === "webhook") {
      await onCreatedWebhook(environmentId, result.value.task);
      return;
    }
    onClose();
  };

  // The copy is saved first, so a failure leaves the task on both machines, never on neither. The
  // delete is revision-checked in its own transaction; on a conflict the original stays and the
  // copy is deleted again, so the edit is not left beside a stale twin.
  const finishMove = async (copy: ScheduledTask) => {
    if (!source) return;
    const removed = await deleteSource({
      environmentId: source.environmentId,
      input: {
        id: source.task.id,
        ...(source.task.revision === undefined ? {} : { expectedRevision: source.task.revision }),
      },
    });
    const machine = sourceLabel ?? source.environmentId;
    const target = environment?.label ?? environmentId;
    if (removed._tag === "Failure") {
      const error = isAtomCommandInterrupted(removed) ? null : squashAtomCommandFailure(removed);
      if (isScheduledTaskRevisionConflict(error)) {
        const undone = await deleteSource({
          environmentId,
          input: {
            id: copy.id,
            ...(copy.revision === undefined ? {} : { expectedRevision: copy.revision }),
          },
        });
        toastManager.add(
          stackedThreadToast({
            type: "error",
            data: { source: "user-action" },
            title: t("Not moved: {name} changed on {machine}", {
              name: source.task.title,
              machine,
            }),
            description:
              undone._tag === "Success"
                ? t(
                    "It was edited after you started the move, so it stays on {machine} and the copy on {target} was removed. Move it again to take the latest version.",
                    { machine, target },
                  )
                : t(
                    "It was edited after you started the move, so it stays on {machine}. The copy on {target} could not be removed; delete it there or keep both.",
                    { machine, target },
                  ),
          }),
        );
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Copied, but {name} is still on {machine}", {
              name: source.task.title,
              machine,
            }),
            description:
              error === null
                ? t("Delete it there to finish the move.")
                : t("{error} Delete it there to finish the move.", { error: String(error) }),
          }),
        );
      }
    } else {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: t("Moved {name} to {machine}", {
            name: draft.title.trim(),
            machine: target,
          }),
        }),
      );
    }
    onClose();
  };

  // The live list can lag behind the change that just refused the save, so the stored task is read
  // now. The draft stays until that read succeeds.
  const [loadingLatest, setLoadingLatest] = useState(false);
  const loadLatest = async () => {
    if (loadingLatest) return;
    setLoadingLatest(true);
    const result = await readTasks({ environmentId, input: {} });
    setLoadingLatest(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(t("Could not load the latest version"), squashAtomCommandFailure(result));
      }
      return;
    }
    const latest = result.value.tasks.find((entry) => entry.id === draft.editingId);
    if (latest === undefined) {
      reportFailure(
        t("Could not load the latest version"),
        t("This scheduled task no longer exists."),
      );
      return;
    }
    onReload(latest);
  };

  return (
    <>
      <SheetHeader>
        <SheetTitle>
          {draft.editingId
            ? t("Edit task")
            : moving
              ? t("Move task")
              : source
                ? t("Duplicate task")
                : t("New task")}
        </SheetTitle>
        <SheetDescription>
          {moving
            ? t(
                "Saves it on the machine you pick, then deletes it from {machine}. Its run history isn't moved.",
                { machine: sourceLabel ?? source.environmentId },
              )
            : t(
                "Run a prompt automatically on an interval, at a fixed time, once at a set date, or when a webhook is called.",
              )}
        </SheetDescription>
      </SheetHeader>

      <SheetPanel>
        {/* Fieldsets default to min-width: min-content, which lets one wide control widen the form past the sheet. */}
        <fieldset disabled={saving} className="min-w-0 space-y-5">
          {!connected ? (
            <p className="text-sm text-destructive-foreground">
              {t("Reconnect this environment before saving.")}
            </p>
          ) : null}
          <Field label={t("Runs on")} htmlFor="scheduled-task-environment">
            <Select
              value={environmentId}
              disabled={task !== null || saving}
              onValueChange={(id) => {
                const next = targetEnvironments.find((entry) => entry.environmentId === id);
                if (!next) return;
                setEnvironmentId(next.environmentId);
                setDraft((current) => ({
                  ...unbindDraftFromThread(current),
                  projectId: projectOnTarget(selectedProject, projectsOn(next.environmentId)),
                  // A copy keeps its source's settings; a model the machine lacks falls back to its default.
                  ...(source
                    ? {}
                    : {
                        modelSelection: null,
                        baseRef: "",
                        startFromOrigin: true,
                        existingWorktreePath: "",
                      }),
                }));
              }}
            >
              <SelectTrigger id="scheduled-task-environment" size="sm">
                <SelectValue>
                  <span className="flex items-center gap-2">
                    <EnvironmentMachineIcon
                      kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
                      className="size-4"
                    />
                    {environment?.label ?? t("Unavailable environment")}
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {targetEnvironments.map((entry) => {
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
                          <span className="block truncate">{entry.label}</span>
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
          </Field>
          {offersShared ? (
            <div className="space-y-3">
              <Field label={t("Runs")}>
                <ToggleGroup
                  aria-label={t("Which machines run this task")}
                  value={[draft.shared ? draft.sharedRunOn : "this"]}
                  disabled={saving || !connected}
                  onValueChange={(values) => {
                    const choice = values[0] as "this" | "every" | "one" | undefined;
                    if (choice === undefined) return;
                    setDraft((current) => ({
                      ...current,
                      shared: choice !== "this",
                      sharedRunOn: choice === "one" ? "one" : "every",
                      // Shared tasks never use a webhook, so a webhook draft falls back to a time.
                      scheduleMode:
                        choice !== "this" && current.scheduleMode === "webhook"
                          ? "fixed"
                          : current.scheduleMode,
                    }));
                  }}
                >
                  <Toggle value="this">
                    <span className="max-w-40 truncate">
                      {t("Only {machine}", {
                        machine: environment?.label ?? t("the machine it runs on"),
                      })}
                    </span>
                  </Toggle>
                  <Toggle value="every">{t("Every machine")}</Toggle>
                  <Toggle value="one">{t("One machine")}</Toggle>
                </ToggleGroup>
              </Field>
              {draft.shared ? (
                <p className="text-sm text-muted-foreground">
                  {draft.sharedRunOn === "one"
                    ? t(
                        "Order for {project}, used by all its one-machine tasks. The first machine that's online runs each run; the next one runs it if the first is offline or its run fails.",
                        { project: selectedProject?.title ?? t("this project") },
                      )
                    : t(
                        "Keeps a copy on each machine, in sync. Each machine runs it on its own schedule.",
                      )}
                </p>
              ) : null}
              {draft.shared ? (
                <ol aria-label={t("Machines")} className="space-y-1.5">
                  {(draft.sharedRunOn === "one" ? machineOrder : sharedMachineIds).flatMap(
                    (machineId, index, ids) => {
                      const entry = sharedMachines.find((item) => item.environmentId === machineId);
                      if (!entry) return [];
                      return [
                        <li key={machineId} className="flex items-center gap-2 text-sm">
                          <Checkbox
                            aria-label={t("Run on {machine}", { machine: entry.label })}
                            checked={!draft.sharedExcludedEnvironmentIds.includes(machineId)}
                            disabled={saving}
                            onCheckedChange={(checked) =>
                              setDraft((current) => ({
                                ...current,
                                sharedExcludedEnvironmentIds: toggleSharedExclusion(
                                  current.sharedExcludedEnvironmentIds,
                                  machineId,
                                  checked === true,
                                ),
                              }))
                            }
                          />
                          <EnvironmentMachineIcon
                            kind={resolveEnvironmentMachineKind(entry.serverConfig)}
                            className="size-4"
                          />
                          <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                          {draft.sharedRunOn === "one" ? (
                            <>
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label={t("Move {machine} up", { machine: entry.label })}
                                disabled={saving || index === 0}
                                onClick={() =>
                                  setDraft((current) => ({
                                    ...current,
                                    sharedMachineOrder: moveMachine(ids, machineId, -1),
                                  }))
                                }
                              >
                                <ChevronUpIcon className="size-3.5" />
                              </Button>
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label={t("Move {machine} down", { machine: entry.label })}
                                disabled={saving || index === ids.length - 1}
                                onClick={() =>
                                  setDraft((current) => ({
                                    ...current,
                                    sharedMachineOrder: moveMachine(ids, machineId, 1),
                                  }))
                                }
                              >
                                <ChevronDownIcon className="size-3.5" />
                              </Button>
                            </>
                          ) : null}
                        </li>,
                      ];
                    },
                  )}
                </ol>
              ) : null}
              {draft.shared && draft.sharedRunOn === "one" && offersWitness ? (
                <Field label={t("Always-on witness")} htmlFor="scheduled-task-witness">
                  <Select
                    value={machineWitness ?? "none"}
                    disabled={saving || sharedProject === null}
                    onValueChange={(value) => {
                      if (value === null) return;
                      setDraft((current) => ({
                        ...current,
                        sharedWitness: value === "none" ? "none" : (value as EnvironmentId),
                      }));
                    }}
                  >
                    <SelectTrigger id="scheduled-task-witness" size="sm">
                      <SelectValue>
                        {machineWitness === null
                          ? t("None")
                          : (sharedMachines.find((entry) => entry.environmentId === machineWitness)
                              ?.label ?? machineWitness)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="none" label={t("None")}>
                        {t("None")}
                      </SelectItem>
                      {witnessChoices.map((machineId) => {
                        const label =
                          sharedMachines.find((item) => item.environmentId === machineId)?.label ??
                          machineId;
                        return (
                          <SelectItem key={machineId} value={machineId} label={label}>
                            {label}
                          </SelectItem>
                        );
                      })}
                    </SelectPopup>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {t(
                      "Its vote counts twice and breaks ties, so with three machines the task still runs while both of the others are off. It also votes for tasks that leave it out, without running them. It can be set once every machine in the order runs this version.",
                    )}
                  </p>
                </Field>
              ) : null}
              {draft.shared && draft.sharedRunOn === "one" ? (
                <div className="space-y-1 text-sm text-warning-foreground" role="status">
                  {editorLinkWarnings.map((warning) => (
                    <p key={warning}>{warning}</p>
                  ))}
                  {editorLinkWarnings.length > 0 ? (
                    <p className="text-muted-foreground">
                      {t("A machine that can't check the ones ahead of it runs the task anyway.")}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {tasksQuery.error ? (
            <p className="text-sm text-destructive-foreground" role="status">
              {tasksQuery.error}
            </p>
          ) : null}
          {conflicted ? (
            <Alert variant="warning">
              <TriangleAlertIcon />
              <AlertTitle>{t("Changed elsewhere")}</AlertTitle>
              <AlertDescription>
                {t(
                  "This task was changed since you opened it, so nothing was saved. Your edits are still below. Loading the latest version replaces them.",
                )}
              </AlertDescription>
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loadingLatest}
                  onClick={() => void loadLatest()}
                >
                  {t("Load latest version")}
                </Button>
              </AlertAction>
            </Alert>
          ) : null}
          {editingTaskMissing ? (
            <p className="text-xs text-destructive-foreground" role="status">
              {t("This scheduled task no longer exists.")}
            </p>
          ) : null}
          <Field label={t("Name")} htmlFor="scheduled-task-title">
            <Input
              id="scheduled-task-title"
              placeholder={t("e.g. Check for Sentry issues")}
              value={draft.title}
              onChange={(event) =>
                setDraft((current) => ({ ...current, title: event.target.value }))
              }
            />
          </Field>

          {supportsDescriptions === true ||
          draft.description !== "" ||
          draft.savedDescription !== "" ? (
            <Field label={t("Description (optional)")} htmlFor="scheduled-task-description">
              <Textarea
                id="scheduled-task-description"
                size="sm"
                aria-describedby="scheduled-task-description-help"
                value={draft.description}
                maxLength={MAX_SCHEDULED_TASK_DESCRIPTION_LENGTH}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, description: event.target.value }))
                }
              />
              <div
                id="scheduled-task-description-help"
                className="grid grid-cols-[1fr_auto] items-start gap-3 text-xs text-muted-foreground"
              >
                <span>
                  {descriptionField === null
                    ? scheduledTaskDescriptionUnsupported(environment?.label ?? environmentId)
                    : t("A short summary shown in the scheduled task list.")}
                </span>
                <span className="tabular-nums">
                  {`${draft.description.length} / ${MAX_SCHEDULED_TASK_DESCRIPTION_LENGTH}`}
                </span>
              </div>
            </Field>
          ) : null}

          {offersGroups ? (
            <Field label={t("Group")} htmlFor="scheduled-task-group">
              <Autocomplete
                items={groupSuggestions}
                value={draft.group}
                onValueChange={(group) => setDraft((current) => ({ ...current, group }))}
              >
                <AutocompleteInput
                  id="scheduled-task-group"
                  aria-describedby="scheduled-task-group-description"
                  maxLength={MAX_THREAD_FOLDER_LENGTH}
                  placeholder={t("No group")}
                  spellCheck={false}
                />
                {groupSuggestions.length > 0 ? (
                  <AutocompletePopup>
                    <AutocompleteList>
                      {(label: string) => (
                        <AutocompleteItem key={label} value={label}>
                          {label}
                        </AutocompleteItem>
                      )}
                    </AutocompleteList>
                  </AutocompletePopup>
                ) : null}
              </Autocomplete>
              <div className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
                <div id="scheduled-task-group-description" className="space-y-0.5">
                  <p>{t("Tasks with the same group are listed and paused together.")}</p>
                  <p>{t("Groups organize scheduled tasks. They do not move chats.")}</p>
                </div>
                <span className="shrink-0 tabular-nums">
                  {`${draft.group.length} / ${MAX_THREAD_FOLDER_LENGTH}`}
                </span>
              </div>
            </Field>
          ) : null}

          {sharing ? null : (
            <ScheduledTaskDestination
              environmentId={environmentId}
              projectId={selectedProjectId}
              threadId={draft.threadId ? (draft.threadId as ThreadId) : null}
              threadMode={draft.threadMode}
              disabled={saving || !connected}
              onSelect={(thread) =>
                setDraft((current) =>
                  thread === null
                    ? { ...unbindDraftFromThread(current), threadMode: "new_thread" }
                    : moveDraftToThread(current, thread),
                )
              }
              onThreadModeChange={
                offersThreadModes
                  ? (threadMode) =>
                      setDraft((current) => ({
                        ...(threadMode === "new_thread" ? unbindDraftFromThread(current) : current),
                        threadMode,
                      }))
                  : undefined
              }
            />
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("Project")} htmlFor="scheduled-task-project">
              <Select
                value={selectedProjectId}
                onValueChange={(projectId) =>
                  setDraft((current) => changeDraftProject(current, projectId ?? ""))
                }
              >
                <SelectTrigger size="sm" id="scheduled-task-project">
                  <SelectValue placeholder={t("Select a project")}>
                    {selectedProject?.title}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id} label={project.title}>
                      <span className="block truncate">{project.title}</span>
                      {allProjects.some(
                        (other) =>
                          other.title === project.title &&
                          (other.environmentId !== project.environmentId ||
                            other.id !== project.id),
                      ) ? (
                        <span className="block max-w-72 truncate text-xs text-muted-foreground">
                          {project.workspaceRoot}
                        </span>
                      ) : null}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>

            <Field label={t("Workspace")} htmlFor="scheduled-task-workspace">
              <Select
                value={draft.workspaceMode}
                onValueChange={(value) =>
                  setDraft((current) => ({ ...current, workspaceMode: value as WorkspaceMode }))
                }
              >
                <SelectTrigger size="sm" id="scheduled-task-workspace">
                  <SelectValue>{t(WORKSPACE_MODE_LABELS[draft.workspaceMode])}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="worktree">{t("Create a new worktree")}</SelectItem>
                  <SelectItem value="root">{t("Use the project checkout")}</SelectItem>
                  <SelectItem value="existing_worktree">{t("Use a specific checkout")}</SelectItem>
                </SelectPopup>
              </Select>
            </Field>
          </div>

          {draft.workspaceMode === "worktree" ? (
            <Field label={t("Base branch")} htmlFor="scheduled-task-base-ref">
              <WorktreeBaseBranchPicker
                key={`${environmentId}:${selectedProjectId}`}
                id="scheduled-task-base-ref"
                environmentId={environmentId}
                cwd={selectedProject?.workspaceRoot ?? null}
                value={automaticBaseRefLoading ? "" : worktreeBaseRef}
                onValueChange={(baseRef) => setDraft((current) => ({ ...current, baseRef }))}
                startFromOrigin={draft.startFromOrigin}
                onStartFromOriginChange={(startFromOrigin) =>
                  setDraft((current) => ({ ...current, startFromOrigin }))
                }
                disabled={saving || !connected}
              />
            </Field>
          ) : null}
          {draft.workspaceMode === "existing_worktree" ? (
            <Field label={t("Checkout path")} htmlFor="scheduled-task-checkout">
              <Input
                id="scheduled-task-checkout"
                value={draft.existingWorktreePath}
                placeholder={"/path/to/checkout"}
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

          <div className="space-y-2">
            <Label
              htmlFor={
                promptSource === "file" ? "scheduled-task-prompt-file" : "scheduled-task-prompt"
              }
            >
              {t("Prompt")}
            </Label>
            {supportsPromptFiles ? (
              <ToggleGroup
                aria-label={t("Where the prompt comes from")}
                value={[promptSource]}
                disabled={saving}
                onValueChange={(values) => {
                  const choice = values[0] as PromptSource | undefined;
                  if (choice === undefined) return;
                  setDraft((current) => ({ ...current, promptSource: choice }));
                }}
              >
                <Toggle value="text">{t("Write it here")}</Toggle>
                <Toggle value="file" disabled={draft.scheduleMode === "webhook"}>
                  {t("Read from a file")}
                </Toggle>
              </ToggleGroup>
            ) : null}
            {supportsPromptFiles && draft.scheduleMode === "webhook" ? (
              <p className="text-sm text-muted-foreground">
                {t("A webhook task fills its prompt from each request.")}
              </p>
            ) : null}
            {promptSource === "file" ? (
              <div className="space-y-2">
                <Input
                  id="scheduled-task-prompt-file"
                  placeholder={"automations/daily.md"}
                  aria-describedby="scheduled-task-prompt-file-help"
                  value={draft.promptFile}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, promptFile: event.target.value }))
                  }
                />
                <p id="scheduled-task-prompt-file-help" className="text-sm text-muted-foreground">
                  {t(
                    "A path from the root of the project's repository. Each run reads it from the remote's default branch, so a push changes the next run.",
                  )}
                </p>
                {promptFileRead ? (
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">
                      {t("Read from {ref} at {commit} on {date}", {
                        ref: promptFileRead.ref,
                        commit: promptFileRead.commit.slice(0, 7),
                        date: new Intl.DateTimeFormat(getFormattingLocale(), {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(new Date(promptFileRead.at)),
                      })}
                    </p>
                    <Textarea
                      aria-label={t("Text it read")}
                      className="max-h-64 overflow-y-auto"
                      readOnly
                      value={draft.prompt}
                    />
                  </div>
                ) : draft.editingId && draft.savedPromptFile === draft.promptFile.trim() ? (
                  <p className="text-sm text-muted-foreground">
                    {t("Not read on this machine yet. Saving or the next run reads it.")}
                  </p>
                ) : null}
              </div>
            ) : (
              <Textarea
                id="scheduled-task-prompt"
                className="max-h-64 overflow-y-auto"
                placeholder={t("What should the agent do each time this runs?")}
                value={draft.prompt}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, prompt: event.target.value }))
                }
              />
            )}
            {promptFileLost ? (
              <Alert variant="warning">
                <TriangleAlertIcon />
                <AlertTitle>{t("Prompt file")}</AlertTitle>
                <AlertDescription>
                  {t(
                    "{machine} runs an older T3.CodeShip that cannot read prompts from files. Saving there would replace {path} with the text above.",
                    { machine: environment?.label ?? environmentId, path: draft.promptFile.trim() },
                  )}
                </AlertDescription>
                <AlertAction>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => setDraft((current) => ({ ...current, promptSource: "text" }))}
                  >
                    {t("Use the text")}
                  </Button>
                </AlertAction>
              </Alert>
            ) : null}
          </div>

          <Field label={t("Model")}>
            <div className="space-y-3">
              {offersDefaultModel ? (
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="scheduled-task-default-model">{t("Use default model")}</Label>
                    <p
                      id="scheduled-task-default-model-description"
                      className="text-sm text-muted-foreground"
                    >
                      {t(
                        "Runs the scheduled tasks model from Settings › Threads, and follows it when it changes.",
                      )}
                    </p>
                  </div>
                  <Switch
                    id="scheduled-task-default-model"
                    aria-describedby="scheduled-task-default-model-description"
                    checked={draft.followsDefaultModel}
                    disabled={saving || !connected}
                    onCheckedChange={(checked) =>
                      setDraft((current) => ({ ...current, followsDefaultModel: checked }))
                    }
                  />
                </div>
              ) : null}
              <ProviderModelPicker
                environmentId={environmentId}
                // The saved selection only seeds new threads; bound runs ignore it.
                disabled={saving || !connected || followsDefaultModel || draft.threadId !== ""}
                activeInstanceId={shownInstanceId}
                model={shownModel}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={modelOptionsByInstance}
                isComposerOwned={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onInstanceModelChange={(instanceId, model) => {
                  const picked = pickedScheduledTaskModel(activeSelection, instanceId, model);
                  if (picked === null) return;
                  setDraft((current) => ({ ...current, modelSelection: picked }));
                }}
                {...(autoPick
                  ? {
                      auto: {
                        checked: isAutoModePickSelected(activeSelection),
                        onSelect: () =>
                          setDraft((current) => ({
                            ...current,
                            modelSelection: autoPick,
                          })),
                      },
                    }
                  : {})}
              />
              {!draft.threadId &&
              activeSelection &&
              activeEntry &&
              !isAutoModePickSelected(activeSelection) ? (
                <TraitsPicker
                  provider={activeEntry.driverKind}
                  models={activeEntry.models}
                  model={activeModel}
                  modelOptions={activeSelection.options ?? []}
                  allowPromptInjectedEffort={false}
                  includePlanAgent={selectsPlanAgent(activeSelection.options)}
                  disabled={saving || !connected}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    setDraft((current) => ({
                      ...current,
                      modelSelection: withModelSelectionOptions(activeSelection, options),
                    }))
                  }
                />
              ) : null}
            </div>
          </Field>

          <div className="space-y-3">
            {task?.schedule.type === "interval" &&
            task.schedule.everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS ? (
              <p className="text-sm text-muted-foreground" role="status">
                {t(
                  "This task uses a legacy interval below one minute. Saving updates it to at least one minute.",
                )}
              </p>
            ) : null}
            {/* Wraps the toggle below the label when both don't fit, as on phones. */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label>{t("Schedule")}</Label>
              {/* Four options outgrow the narrowest phones, so they scroll instead of the sheet. */}
              <div className="max-w-full overflow-x-auto">
                <ToggleGroup
                  aria-label={t("Schedule type")}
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
                          mode === "once" && !current.runAt
                            ? new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000)
                            : null;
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
                  <Toggle value="fixed">{t("At a time")}</Toggle>
                  {offersOnce || draft.scheduleMode === "once" ? (
                    <Toggle value="once">{t("Once")}</Toggle>
                  ) : null}
                  <Toggle value="interval">{t("Every interval")}</Toggle>
                  <Toggle
                    value="webhook"
                    disabled={
                      sharing || (webhookDenial !== undefined && draft.scheduleMode !== "webhook")
                    }
                  >
                    {t("On webhook")}
                  </Toggle>
                </ToggleGroup>
              </div>
            </div>

            {webhookDenial !== undefined ? (
              <ManagedNotice>
                {draft.scheduleMode === "webhook"
                  ? t(
                      "{reason} Switch this task to a time or an interval, or turn it off, to save it.",
                      {
                        reason: webhookDenial,
                      },
                    )
                  : webhookDenial}
              </ManagedNotice>
            ) : null}
            {/* A disabled task still saves, so keep its fields reachable for fixing. */}
            {draft.scheduleMode === "webhook" &&
            webhookDenial !== undefined &&
            draft.enabled ? null : draft.scheduleMode === "webhook" ? (
              <div className="space-y-4">
                <WebhookEndpointField environmentId={environmentId} task={liveTask} />
                <p className="text-xs text-muted-foreground">
                  {t(
                    "Each request runs the prompt. Use {{body.path}}, {{headers.name}}, {{query.name}}, {{body}} or {{request}} in the prompt; only what it names reaches the agent.",
                  )}
                </p>
                <Field
                  label={t("Skip requests older than")}
                  hint={t("minutes, optional")}
                  htmlFor="scheduled-task-max-age"
                >
                  <Input
                    id="scheduled-task-max-age"
                    type="number"
                    nativeInput
                    min={1}
                    max={MAX_WEBHOOK_DELIVERY_AGE_MINUTES}
                    placeholder={t("Run every request")}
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
                  label={t("Duplicate request key")}
                  hint={t("template, optional")}
                  htmlFor="scheduled-task-replay-key"
                >
                  <Input
                    id="scheduled-task-replay-key"
                    placeholder={"{{headers.delivery-id}}"}
                    value={draft.replayKey}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, replayKey: event.target.value }))
                    }
                  />
                </Field>
                <p className="text-xs text-muted-foreground">
                  {t("Requests with the same key run only once within 7 days.")}
                </p>
                <Field
                  label={t("Coalesce key")}
                  hint={t("template, optional")}
                  htmlFor="scheduled-task-coalesce-key"
                >
                  <Input
                    id="scheduled-task-coalesce-key"
                    placeholder={"{{body.id}}"}
                    value={draft.coalesceKey}
                    onChange={(event) =>
                      setDraft((current) => ({ ...current, coalesceKey: event.target.value }))
                    }
                  />
                </Field>
                <Field
                  label={t("Coalesce window")}
                  hint={t("seconds, 10–3600")}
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
                  {t(
                    "Coalescing runs the latest payload once when the window from the first delivery closes. Empty keys run normally.",
                  )}
                </p>
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="scheduled-task-signature">{t("Require signature")}</Label>
                    <p className="text-sm text-muted-foreground">
                      {t("Reject requests without a valid signature.")}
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
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t("Scheme")} htmlFor="scheduled-task-signature-scheme">
                      <Select
                        value={draft.signatureScheme}
                        onValueChange={(value) =>
                          setDraft((current) => ({
                            ...current,
                            signatureScheme:
                              value === "standard-webhooks" ? "standard-webhooks" : "hmac-sha256",
                          }))
                        }
                      >
                        <SelectTrigger size="sm" id="scheduled-task-signature-scheme">
                          <SelectValue>
                            {draft.signatureScheme === "standard-webhooks"
                              ? t("Standard Webhooks")
                              : t("HMAC-SHA256 of the body")}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="hmac-sha256">
                            {t("HMAC-SHA256 of the body")}
                          </SelectItem>
                          <SelectItem value="standard-webhooks">
                            {t("Standard Webhooks")}
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </Field>
                    {draft.signatureScheme === "hmac-sha256" ? (
                      <>
                        <Field label={t("Header")} htmlFor="scheduled-task-signature-header">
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
                        <Field label={t("Prefix")} htmlFor="scheduled-task-signature-prefix">
                          <Input
                            id="scheduled-task-signature-prefix"
                            value={draft.signaturePrefix}
                            placeholder={t("None")}
                            onChange={(event) =>
                              setDraft((current) => ({
                                ...current,
                                signaturePrefix: event.target.value,
                              }))
                            }
                          />
                        </Field>
                        <Field label={t("Encoding")} htmlFor="scheduled-task-signature-encoding">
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
                              <SelectItem value="hex">{"hex"}</SelectItem>
                              <SelectItem value="base64">{"base64"}</SelectItem>
                            </SelectPopup>
                          </Select>
                        </Field>
                      </>
                    ) : null}
                    <Field label={t("Secret")} htmlFor="scheduled-task-signature-secret">
                      <Input
                        id="scheduled-task-signature-secret"
                        type="password"
                        autoComplete="off"
                        value={draft.signatureSecret}
                        placeholder={
                          liveTask?.schedule.type === "webhook" && liveTask.webhook?.hasSecret
                            ? t("Unchanged")
                            : draft.signatureScheme === "standard-webhooks"
                              ? t("Secret starting with whsec_")
                              : t("Shared secret")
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
            ) : draft.scheduleMode === "once" ? (
              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor="scheduled-task-run-at">{t("Run on")}</Label>
                <Input
                  type="datetime-local"
                  id="scheduled-task-run-at"
                  nativeInput
                  className="w-56"
                  value={draft.runAt}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, runAt: event.target.value }))
                  }
                />
              </div>
            ) : draft.scheduleMode === "fixed" ? (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <Label htmlFor="scheduled-task-time">{t("Run at")}</Label>
                    <Input
                      type="time"
                      id="scheduled-task-time"
                      aria-describedby={
                        runAtZone === undefined ? undefined : "scheduled-task-time-zone"
                      }
                      nativeInput
                      className="w-32"
                      value={draft.timeOfDay}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, timeOfDay: event.target.value }))
                      }
                    />
                    {runAtZone === undefined ? null : (
                      <span id="scheduled-task-time-zone" className="text-xs text-muted-foreground">
                        {runAtZone}
                      </span>
                    )}
                    <span className="text-xs text-muted-foreground">{t("on")}</span>
                  </div>
                  <ToggleGroup
                    multiple
                    variant="outline"
                    size="sm"
                    aria-label={t("Days to run")}
                    value={[...draft.weekdays].map(String)}
                    onValueChange={(values) => {
                      if (values.length === 0) return;
                      setDraft((current) => ({
                        ...current,
                        weekdays: new Set(values.map(Number)),
                      }));
                    }}
                  >
                    {WEEKDAY_ORDER.map((day) => (
                      <Toggle key={day} value={String(day)} aria-label={t(WEEKDAY_LABELS[day]!)}>
                        {t(WEEKDAY_SHORT[day]!)}
                      </Toggle>
                    ))}
                  </ToggleGroup>
                </div>
                {/* Each server reads the time in its own zone, which a remote machine may not share. */}
                <p className="text-xs text-muted-foreground">
                  {sharing
                    ? t("Each machine runs it at this time by its own clock.")
                    : t("Uses the clock on {name}.", {
                        name: environment?.label ?? t("the machine that runs it"),
                      })}
                </p>
                {offersCatchUp ? (
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0 space-y-1">
                      <Label htmlFor="scheduled-task-catch-up">{t("Catch up a missed run")}</Label>
                      <p
                        id="scheduled-task-catch-up-description"
                        className="text-xs text-muted-foreground"
                      >
                        {t(
                          "If the machine was off or asleep at the time, run once when it is back, unless the next run comes sooner.",
                        )}
                      </p>
                    </div>
                    <Switch
                      id="scheduled-task-catch-up"
                      aria-describedby="scheduled-task-catch-up-description"
                      checked={catchUpMissedRun}
                      disabled={saving || !connected}
                      onCheckedChange={(checked) =>
                        setDraft((current) => ({ ...current, catchUpMissedRun: checked }))
                      }
                    />
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Label htmlFor="scheduled-task-interval">{t("Run every")}</Label>
                <Input
                  type="number"
                  id="scheduled-task-interval"
                  nativeInput
                  min={1}
                  step="any"
                  className="w-24"
                  value={draft.intervalMinutes}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, intervalMinutes: event.target.value }))
                  }
                />
                <span className="text-xs text-muted-foreground">{t("minutes")}</span>
              </div>
            )}
          </div>

          {offersRunCondition ? (
            <Field label={t("Check before running")} htmlFor="scheduled-task-check-command">
              <div className="space-y-2">
                <Input
                  id="scheduled-task-check-command"
                  aria-describedby="scheduled-task-check-description"
                  placeholder={SCHEDULE_CHECK_EXAMPLE}
                  value={draft.runCondition.command}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      runCondition: { ...current.runCondition, command: event.target.value },
                    }))
                  }
                />
                <div className="flex items-center gap-2">
                  <Label htmlFor="scheduled-task-check-timeout">{t("Time limit")}</Label>
                  <Input
                    type="number"
                    id="scheduled-task-check-timeout"
                    nativeInput
                    min={1}
                    max={MAX_RUN_CONDITION_TIMEOUT_SECONDS}
                    className="w-24"
                    disabled={draft.runCondition.command.trim() === ""}
                    value={draft.runCondition.timeoutSeconds}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        runCondition: {
                          ...current.runCondition,
                          timeoutSeconds: event.target.value,
                        },
                      }))
                    }
                  />
                  <span className="text-xs text-muted-foreground">{t("seconds")}</span>
                </div>
                <p id="scheduled-task-check-description" className="text-xs text-muted-foreground">
                  {runConditionHelpText()}
                </p>
              </div>
            </Field>
          ) : null}

          {offersDelegateProviders && delegateProviderChoices.length > 0 ? (
            <div className="space-y-2">
              <p id="scheduled-task-delegates-label" className="text-sm font-medium">
                {t("Hands work to")}
              </p>
              <ToggleGroup
                multiple
                variant="outline"
                size="sm"
                aria-labelledby="scheduled-task-delegates-label"
                aria-describedby="scheduled-task-delegates-description"
                disabled={saving || !connected}
                value={[...draft.delegateProviders]}
                onValueChange={(values) =>
                  setDraft((current) => ({
                    ...current,
                    delegateProviders: delegateProviderChoices.filter((driver) =>
                      values.includes(driver),
                    ),
                  }))
                }
              >
                {delegateProviderChoices.map((driver) => (
                  <Toggle key={driver} value={driver}>
                    {providerDriverDisplayName(driver)}
                  </Toggle>
                ))}
              </ToggleGroup>
              <p
                id="scheduled-task-delegates-description"
                className="text-xs text-muted-foreground"
              >
                {t(
                  "Providers this task delegates work to. A scheduled run is skipped while every account of one is out of usage.",
                )}
              </p>
            </div>
          ) : null}

          {offersLiveRuns ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Label htmlFor="scheduled-task-live-runs">{t("Live runs")}</Label>
                <Input
                  type="number"
                  id="scheduled-task-live-runs"
                  nativeInput
                  min={1}
                  max={MAX_SCHEDULED_TASK_MAX_LIVE_RUNS}
                  className="w-24"
                  aria-describedby="scheduled-task-live-runs-description"
                  disabled={saving || !connected}
                  value={draft.maxLiveRuns}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, maxLiveRuns: event.target.value }))
                  }
                />
              </div>
              <p
                id="scheduled-task-live-runs-description"
                className="text-xs text-muted-foreground"
              >
                {liveRunLimitHelpText()}
              </p>
            </div>
          ) : null}

          {runConditionLost ? (
            <Alert variant="warning">
              <TriangleAlertIcon />
              <AlertTitle>{t("Check before running")}</AlertTitle>
              <AlertDescription>
                {t(
                  "{machine} runs an older T3.CodeShip that cannot run checks. Saving there would drop this task's check.",
                  { machine: environment?.label ?? environmentId },
                )}
              </AlertDescription>
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      runCondition: { ...current.runCondition, command: "" },
                    }))
                  }
                >
                  {t("Remove check")}
                </Button>
              </AlertAction>
            </Alert>
          ) : null}

          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <Label htmlFor="scheduled-task-enabled">{t("Enabled")}</Label>
              <p id="scheduled-task-enabled-description" className="text-sm text-muted-foreground">
                {t("Disabled tasks stay saved but do not run.")}
              </p>
            </div>
            <Switch
              id="scheduled-task-enabled"
              aria-describedby="scheduled-task-enabled-description"
              checked={draft.enabled}
              onCheckedChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
            />
          </div>
        </fieldset>
      </SheetPanel>

      <SheetFooter>
        <SheetClose render={<Button variant="outline" size="sm" disabled={saving} />}>
          {t("Cancel")}
        </SheetClose>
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
          {draft.editingId ? t("Save task") : moving ? t("Move task") : t("Create task")}
        </Button>
      </SheetFooter>
    </>
  );
}
