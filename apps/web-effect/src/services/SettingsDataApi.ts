import {
  ClientServerSettingsPatch,
  CommandId,
  DatabaseStorageStatus,
  DEFAULT_SERVER_SETTINGS,
  defaultInstanceIdForDriver,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectIconOverride,
  ProjectId,
  ProjectScript,
  ModelSelection,
  ProviderInstanceId,
  ProviderOptionDescriptor,
  ProjectTrackedFolder,
  ScheduledTask,
  ScheduledTaskId,
  ScheduledTaskWebhookDeliveryId,
  ServerSettings,
  StorageCleanupReport,
  ThreadEnvMode,
  ThreadId,
  EnvironmentId,
  type ScopedProjectRef,
  type ScopedThreadRef,
  WS_METHODS,
  WorktreeLayoutCommand,
  KeybindingCommand,
  T3_PROJECT_FILE_NAME,
  type T3ProjectFileScript,
  type OrchestrationProjectShell,
  type ScheduledTaskUpsertInput,
  type ServerConfig as ServerConfigValue,
  type ServerProcessSignal,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Redacted from "effect/Redacted";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";

import * as DataResourceMonitorApi from "../components/settings/DataResourceMonitorApi.ts";
import * as DataProjectFoldersApi from "../components/settings/DataProjectFoldersApi.ts";
import type * as Environments from "./Environments.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { msg } from "gt-i18n";
import { asText, withDetail } from "../i18n/messages.ts";

const DATA_SETTINGS_KEYS = [
  "addProjectBaseDirectory",
  "ghqCloneLayout",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "responseStreamingMode",
  "threadTitleInstructions",
  "textGenerationModelSelection",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "defaultModelSelection",
  "fallbackModelSelection",
  "worktreesDirectory",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "storageCleanup",
  "worktreeCleanup",
  "enableProviderUpdateChecks",
  "continueThreadsAfterServerUpdate",
  "keepAwakeWhileAgentsWork",
  "backgroundActivity",
  "projectSettingsOverrides",
] as const;

/** The server settings the Projects/Threads/Worktrees/Maintenance sections read. */
export const DataServerSettings = ServerSettings.mapFields(Struct.pick(DATA_SETTINGS_KEYS));
export type DataServerSettings = typeof DataServerSettings.Type;

export const DataSettingsPatch = ClientServerSettingsPatch.mapFields(
  Struct.pick(DATA_SETTINGS_KEYS),
);
export type DataSettingsPatch = typeof DataSettingsPatch.Type;

export const DEFAULT_DATA_SETTINGS: DataServerSettings = Struct.pick(
  DEFAULT_SERVER_SETTINGS,
  DATA_SETTINGS_KEYS,
);

/** Applies a patch the way the server merges it, so a section can show the change at once. */
export function applyDataSettingsPatch(
  current: DataServerSettings,
  patch: DataSettingsPatch,
): DataServerSettings {
  const { storageCleanup, backgroundActivity, projectSettingsOverrides, ...rest } = patch;
  return {
    ...current,
    ...rest,
    // The server merges override entries by project id.
    projectSettingsOverrides: projectSettingsOverrides
      ? { ...current.projectSettingsOverrides, ...projectSettingsOverrides }
      : current.projectSettingsOverrides,
    storageCleanup: storageCleanup
      ? { ...current.storageCleanup, ...storageCleanup }
      : current.storageCleanup,
    backgroundActivity: backgroundActivity
      ? {
          ...current.backgroundActivity,
          ...backgroundActivity,
          overrides: backgroundActivity.overrides ?? current.backgroundActivity.overrides,
        }
      : current.backgroundActivity,
  } as DataServerSettings;
}

export const DataProject = Schema.Struct({
  id: ProjectId,
  environmentId: EnvironmentId,
  title: Schema.String,
  workspaceRoot: Schema.String,
  repositoryName: Schema.NullOr(Schema.String),
  faviconPath: Schema.NullOr(Schema.String),
  projectIcon: Schema.NullOr(ProjectIconOverride),
  pinned: Schema.Boolean,
  archived: Schema.Boolean,
  autoPull: Schema.Boolean,
  defaultThreadEnvMode: Schema.NullOr(ThreadEnvMode),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  trackedFolders: Schema.Array(ProjectTrackedFolder),
});
export type DataProject = typeof DataProject.Type;

export const ArchivedThreadRow = Schema.Struct({
  id: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  title: Schema.String,
  archivedAt: Schema.String,
  createdAt: Schema.String,
});
export type ArchivedThreadRow = typeof ArchivedThreadRow.Type;

export const DataArchiveSnapshot = Schema.Struct({
  projects: Schema.Array(DataProject),
  threads: Schema.Array(ArchivedThreadRow),
});
export type DataArchiveSnapshot = typeof DataArchiveSnapshot.Type;

/** A scheduled task and the environment that runs it. */
export const DataScheduledTask = Schema.Struct({
  ...ScheduledTask.fields,
  environmentId: EnvironmentId,
});
export type DataScheduledTask = typeof DataScheduledTask.Type;

/** A scheduled task on one environment. */
export interface ScopedTaskRef {
  readonly environmentId: EnvironmentId;
  readonly taskId: ScheduledTaskId;
}

export const DataScheduledTasks = Schema.Struct({
  tasks: Schema.Array(DataScheduledTask),
  timeZone: Schema.NullOr(Schema.String),
});
export type DataScheduledTasks = typeof DataScheduledTasks.Type;

export const DataWebhookDeliveryDetail = Schema.Struct({
  id: ScheduledTaskWebhookDeliveryId,
  receivedAt: Schema.String,
  method: Schema.String,
  outcome: Schema.String,
  signatureVerified: Schema.Boolean,
  pendingWindow: Schema.Boolean,
  missingFields: Schema.Array(Schema.String),
  error: Schema.NullOr(Schema.String),
  query: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  body: Schema.String,
  bodyTruncated: Schema.Boolean,
  renderedPrompt: Schema.NullOr(Schema.String),
});
export type DataWebhookDeliveryDetail = typeof DataWebhookDeliveryDetail.Type;

export const DataThreadHit = Schema.Struct({
  id: ThreadId,
  environmentId: EnvironmentId,
  title: Schema.String,
  projectId: ProjectId,
});
export type DataThreadHit = typeof DataThreadHit.Type;

export const DataT3FileScripts = Schema.Struct({
  status: Schema.Literals(["missing", "invalid", "valid"]),
  scripts: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      command: Schema.String,
      icon: Schema.NullOr(Schema.String),
      runOnWorktreeCreate: Schema.Boolean,
      async: Schema.Boolean,
      runOnSettle: Schema.Boolean,
      stopOnSettle: Schema.Boolean,
      previewUrl: Schema.NullOr(Schema.String),
      autoOpenPreview: Schema.Boolean,
    }),
  ),
});
export type DataT3FileScripts = typeof DataT3FileScripts.Type;

export const DataKeybinding = Schema.Struct({
  command: Schema.String,
  /** The rule's key as the keybindings file writes it, such as `mod+shift+d`. */
  key: Schema.String,
});
export type DataKeybinding = typeof DataKeybinding.Type;

export const DataResourceHistory = Schema.Struct({
  readAt: Schema.String,
  windowMs: Schema.Number,
  bucketMs: Schema.Number,
  sampleIntervalMs: Schema.Number,
  sampleCount: Schema.Number,
  totalCpuSeconds: Schema.Number,
  buckets: Schema.Array(
    Schema.Struct({
      startedAt: Schema.String,
      avgCpuPercent: Schema.Number,
      maxCpuPercent: Schema.Number,
      maxRssBytes: Schema.Number,
    }),
  ),
  processes: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      pid: Schema.Number,
      command: Schema.String,
      depth: Schema.Number,
      isServerRoot: Schema.Boolean,
      currentCpuPercent: Schema.Number,
      avgCpuPercent: Schema.Number,
      maxCpuPercent: Schema.Number,
      cpuSeconds: Schema.Number,
      maxRssBytes: Schema.Number,
    }),
  ),
  error: Schema.NullOr(Schema.String),
});
export type DataResourceHistory = typeof DataResourceHistory.Type;

export const DataWebhookDelivery = Schema.Struct({
  id: ScheduledTaskWebhookDeliveryId,
  receivedAt: Schema.String,
  outcome: Schema.String,
  method: Schema.String,
  signatureVerified: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type DataWebhookDelivery = typeof DataWebhookDelivery.Type;

export const DataProcess = Schema.Struct({
  pid: Schema.Number,
  startTimeMs: Schema.Number,
  ppid: Schema.Number,
  status: Schema.String,
  cpuPercent: Schema.Number,
  rssBytes: Schema.Number,
  elapsed: Schema.String,
  command: Schema.String,
  depth: Schema.Number,
});
export type DataProcess = typeof DataProcess.Type;

export const DataProcessDiagnostics = Schema.Struct({
  serverPid: Schema.Number,
  readAt: Schema.String,
  processCount: Schema.Number,
  totalRssBytes: Schema.Number,
  totalCpuPercent: Schema.Number,
  processes: Schema.Array(DataProcess),
  error: Schema.NullOr(Schema.String),
});
export type DataProcessDiagnostics = typeof DataProcessDiagnostics.Type;

export const DataTraceDiagnostics = Schema.Struct({
  traceFilePath: Schema.String,
  readAt: Schema.String,
  recordCount: Schema.Number,
  parseErrorCount: Schema.Number,
  failureCount: Schema.Number,
  slowSpanCount: Schema.Number,
  slowSpanThresholdMs: Schema.Number,
  topSpans: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      count: Schema.Number,
      failureCount: Schema.Number,
      averageDurationMs: Schema.Number,
      maxDurationMs: Schema.Number,
    }),
  ),
  slowestSpans: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      durationMs: Schema.Number,
      endedAt: Schema.String,
      traceId: Schema.String,
    }),
  ),
  commonFailures: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      cause: Schema.String,
      count: Schema.Number,
      lastSeenAt: Schema.String,
    }),
  ),
  latestFailures: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      cause: Schema.String,
      durationMs: Schema.Number,
      endedAt: Schema.String,
    }),
  ),
  logs: Schema.Array(
    Schema.Struct({
      spanName: Schema.String,
      traceId: Schema.String,
      level: Schema.String,
      message: Schema.String,
      seenAt: Schema.String,
    }),
  ),
  error: Schema.NullOr(Schema.String),
});
export type DataTraceDiagnostics = typeof DataTraceDiagnostics.Type;

export const DataStorageReport = Schema.NullOr(StorageCleanupReport);
export type DataStorageReport = typeof DataStorageReport.Type;
export const DataDatabaseStatus = Schema.NullOr(DatabaseStorageStatus);
export type DataDatabaseStatus = typeof DataDatabaseStatus.Type;

export interface DataProjectUpdate extends ScopedProjectRef {
  readonly title?: string;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly faviconPath?: string | null;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  readonly autoPull?: boolean;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly trackFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
  readonly untrackFolders?: ReadonlyArray<string>;
}

export interface DataBranch {
  readonly name: string;
  readonly isRemote: boolean;
  readonly isDefault: boolean;
  readonly current: boolean;
  readonly worktreePath: string | null;
}

export interface DataBranchPage {
  readonly refs: ReadonlyArray<DataBranch>;
  readonly totalCount: number;
}

export const DataModelOption = Schema.Struct({
  provider: ProviderInstanceId,
  providerLabel: Schema.String,
  model: Schema.String,
  modelLabel: Schema.String,
  supportsTextGeneration: Schema.Boolean,
  descriptors: Schema.Array(ProviderOptionDescriptor),
  /** The provider's driver kind, for its icon and the automatic default's driver grouping. */
  driver: Schema.optional(Schema.String),
  /** The provider instance can run now (apps/web's `isProviderInstanceHealthy`). */
  providerHealthy: Schema.optional(Schema.Boolean),
  /** Available and not in error: the automatic default's weaker fallback. */
  providerSelectable: Schema.optional(Schema.Boolean),
  /** The driver's built-in instance, ordered before its custom instances. */
  instanceIsDefault: Schema.optional(Schema.Boolean),
  isDefault: Schema.optional(Schema.Boolean),
  isCustom: Schema.optional(Schema.Boolean),
  /** The name a picker trigger shows, without a leading sub-provider such as "GPT". */
  shortLabel: Schema.optional(Schema.String),
  /** An older model the picker folds behind "Show more". */
  isLegacy: Schema.optional(Schema.Boolean),
});
export type DataModelOption = typeof DataModelOption.Type;

// apps/web shows these as a toast title with the server's detail beneath; one line here joins them.
const REQUEST_TEXT = {
  updateSettings: (detail: string) => asText(msg`Could not save settings: ${{ detail }}`),
  archiveSnapshot: (detail: string) => withDetail(msg("Could not load archived threads"), detail),
  unarchiveThread: (detail: string) => withDetail(msg("Failed to unarchive thread"), detail),
  deleteThread: (detail: string) => withDetail(msg("Failed to delete thread"), detail),
  createProject: (detail: string) => withDetail(msg("Could not create the project"), detail),
  addProject: (detail: string) => withDetail(msg("Failed to add project"), detail),
  cloneProject: (detail: string) => withDetail(msg("Clone failed"), detail),
  updateProject: (detail: string) => asText(msg`Could not update project: ${{ detail }}`),
  deleteProject: (detail: string) => withDetail(msg("Failed to remove project"), detail),
  scheduledTasks: (detail: string) => withDetail(msg("Could not load scheduled tasks"), detail),
  upsertScheduledTask: (detail: string) => withDetail(msg("Could not save scheduled task"), detail),
  webhookDelivery: (detail: string) => asText(msg`Could not load delivery: ${{ detail }}`),
  searchThreads: (detail: string) => asText(msg`Could not search threads: ${{ detail }}`),
  listBranches: (detail: string) => asText(msg`Could not list branches: ${{ detail }}`),
  searchImages: (detail: string) => asText(msg`Could not search images: ${{ detail }}`),
  projectFileScripts: (detail: string) => asText(msg`Could not read t3.json: ${{ detail }}`),
  removeScriptShortcut: (detail: string) => asText(msg`Could not remove shortcut: ${{ detail }}`),
  saveScriptShortcut: (detail: string) => asText(msg`Could not save shortcut: ${{ detail }}`),
  layoutCommands: (detail: string) =>
    withDetail(msg("Could not load the worktree layout commands"), detail),
  approveLayoutCommand: (detail: string) =>
    withDetail(msg("Could not approve the command"), detail),
  revokeLayoutCommand: (detail: string) => withDetail(msg("Could not revoke the approval"), detail),
  resourceHistory: (detail: string) => asText(msg`Could not read resource history: ${{ detail }}`),
  setScheduledTaskEnabled: (detail: string) =>
    withDetail(msg("Could not update scheduled task"), detail),
  runScheduledTaskNow: (detail: string) =>
    withDetail(msg("Could not update scheduled task"), detail),
  deleteScheduledTask: (detail: string) =>
    withDetail(msg("Could not update scheduled task"), detail),
  rotateWebhookToken: (detail: string) => withDetail(msg("Could not rotate webhook URL"), detail),
  webhookDeliveries: (detail: string) => asText(msg`Could not load deliveries: ${{ detail }}`),
  processDiagnostics: (detail: string) =>
    asText(msg`Could not read process diagnostics: ${{ detail }}`),
  traceDiagnostics: (detail: string) =>
    asText(msg`Could not read trace diagnostics: ${{ detail }}`),
  storageCleanupReport: (detail: string) => withDetail(msg("Could not load the last run."), detail),
  runStorageCleanup: (detail: string) => asText(msg`Cleanup failed: ${{ detail }}`),
  databaseStorage: (detail: string) => asText(msg`Could not read database storage: ${{ detail }}`),
  reclaimDatabaseSpace: (detail: string) => asText(msg`Could not reclaim space: ${{ detail }}`),
};

const RESOURCE_MONITOR_TEXT = {
  resourceTelemetry: (detail: string) =>
    asText(msg`Could not read resource telemetry: ${{ detail }}`),
  resourceTelemetryHistory: (detail: string) =>
    asText(msg`Could not read resource history: ${{ detail }}`),
  retry: (detail: string) => withDetail(msg("Could not restart resource monitor"), detail),
};

const FOLDERS_TEXT = {
  listFolders: (detail: string) => asText(msg`Could not list folders: ${{ detail }}`),
  scanFolders: (detail: string) => asText(msg`Could not scan folders: ${{ detail }}`),
  browseFolders: (detail: string) => asText(msg`Could not list folders: ${{ detail }}`),
};

class SettingsDataRequestError extends Schema.TaggedError<SettingsDataRequestError>()(
  "SettingsDataRequestError",
  {
    operation: Schema.Literals(Object.keys(REQUEST_TEXT) as Array<keyof typeof REQUEST_TEXT>),
    /** The thread, project or scheduled task the request was about. */
    entityId: Schema.optional(Schema.String),
    /** The checkout the request read. */
    cwd: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.entityId ?? this.cwd;
    return `Settings data operation '${this.operation}' failed${target === undefined ? "" : ` for ${target}`}`;
  }
}

class ScriptShortcutUnsupportedError extends Schema.TaggedError<ScriptShortcutUnsupportedError>()(
  "ScriptShortcutUnsupportedError",
  {
    scriptId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "This action cannot have a shortcut.";
  }
}

export type SettingsDataError =
  | SettingsDataRequestError
  | ScriptShortcutUnsupportedError
  | DataResourceMonitorApi.ResourceMonitorRequestError
  | DataResourceMonitorApi.ProcessSignalError
  | DataProjectFoldersApi.ProjectFoldersRequestError
  | Environments.ClientError;

/** A failure's title, resolved now in the language on screen, then the server's own detail. */
const causeDetail = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "message" in cause
    ? String((cause as { readonly message: unknown }).message)
    : String(cause);

/**
 * What a section shows for a SettingsDataApi failure: a `msg()` string with the server's detail
 * as a variable, so the section resolves it in its own language with `messagesFor(locale)`.
 */
export function dataErrorText(error: SettingsDataError): string {
  switch (error._tag) {
    case "SettingsDataRequestError":
      return REQUEST_TEXT[error.operation](causeDetail(error.cause));
    case "ResourceMonitorRequestError":
      return RESOURCE_MONITOR_TEXT[error.operation](causeDetail(error.cause));
    case "ProjectFoldersRequestError":
      return FOLDERS_TEXT[error.operation](causeDetail(error.cause));
    case "ProcessSignalError":
      return withDetail(msg`Could not send ${{ signal: error.signal }}`, causeDetail(error.cause));
    default:
      return error.message;
  }
}

type DataError = SettingsDataRequestError | Environments.ClientError;

export class SettingsDataApi extends Context.Service<
  SettingsDataApi,
  DataResourceMonitorApi.DataResourceMonitorApi &
    DataProjectFoldersApi.DataProjectFoldersApi & {
      readonly settings: Stream.Stream<DataServerSettings>;
      /** Enabled provider models, read once from a server config snapshot. */
      readonly providerModels: Effect.Effect<ReadonlyArray<DataModelOption>>;
      readonly updateSettings: (
        patch: DataSettingsPatch,
      ) => Effect.Effect<DataServerSettings, DataError>;
      readonly archiveSnapshot: Effect.Effect<DataArchiveSnapshot, DataError>;
      readonly unarchiveThread: (thread: ScopedThreadRef) => Effect.Effect<void, DataError>;
      readonly deleteThread: (thread: ScopedThreadRef) => Effect.Effect<void, DataError>;
      readonly createProject: (name: string) => Effect.Effect<ProjectId, DataError>;
      readonly addProject: (input: {
        readonly title: string;
        readonly workspaceRoot: string;
      }) => Effect.Effect<ProjectId, DataError>;
      readonly cloneProject: (input: {
        readonly title: string;
        readonly remoteUrl: string;
        readonly destinationPath: string;
      }) => Effect.Effect<ProjectId, DataError>;
      readonly updateProject: (input: DataProjectUpdate) => Effect.Effect<void, DataError>;
      readonly deleteProject: (project: ScopedProjectRef) => Effect.Effect<void, DataError>;
      readonly scheduledTasks: Stream.Stream<DataScheduledTasks, DataError>;
      /** The signing secret travels apart from `input` so it can stay redacted until the RPC. */
      readonly upsertScheduledTask: (
        input: Omit<ScheduledTaskUpsertInput, "commandId"> & {
          readonly environmentId: EnvironmentId;
        },
        secret: Redacted.Redacted<string> | null,
      ) => Effect.Effect<void, DataError>;
      readonly webhookDelivery: (input: {
        readonly task: ScopedTaskRef;
        readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      }) => Effect.Effect<DataWebhookDeliveryDetail, DataError>;
      readonly searchThreads: (input: {
        readonly query: string;
        readonly projectId: ProjectId | null;
      }) => Effect.Effect<ReadonlyArray<DataThreadHit>, DataError>;
      /** Image files in a project folder, for choosing a favicon. */
      /** A page of a checkout's refs matching `query`, for apps/web's worktree base branch picker. */
      readonly listBranches: (input: {
        readonly cwd: string;
        readonly query: string;
      }) => Effect.Effect<DataBranchPage, DataError>;
      readonly searchImages: (input: {
        readonly cwd: string;
        readonly query: string;
        /** The project the folder belongs to, so "All environments" asks its own environment. */
        readonly project?: ScopedProjectRef;
      }) => Effect.Effect<ReadonlyArray<string>, DataError>;
      /** `project` routes the read to the project's environment under "All environments". */
      readonly projectFileScripts: (
        cwd: string,
        project?: ScopedProjectRef,
      ) => Effect.Effect<DataT3FileScripts, DataError>;
      readonly keybindings: Stream.Stream<ReadonlyArray<DataKeybinding>>;
      readonly setScriptShortcut: (input: {
        readonly scriptId: string;
        readonly key: string | null;
        readonly previousKey: string | null;
      }) => Effect.Effect<void, DataError | ScriptShortcutUnsupportedError>;
      readonly layoutCommands: (
        project: ScopedProjectRef,
      ) => Effect.Effect<ReadonlyArray<WorktreeLayoutCommand>, DataError>;
      readonly approveLayoutCommand: (input: {
        readonly project: ScopedProjectRef;
        readonly kind: WorktreeLayoutCommand["kind"];
        readonly command: string | null;
      }) => Effect.Effect<ReadonlyArray<WorktreeLayoutCommand>, DataError>;
      readonly resourceHistory: (input: {
        readonly windowMs: number;
        readonly bucketMs: number;
      }) => Effect.Effect<DataResourceHistory, DataError>;
      readonly setScheduledTaskEnabled: (input: {
        readonly task: ScopedTaskRef;
        readonly enabled: boolean;
      }) => Effect.Effect<void, DataError>;
      readonly runScheduledTaskNow: (task: ScopedTaskRef) => Effect.Effect<void, DataError>;
      readonly deleteScheduledTask: (task: ScopedTaskRef) => Effect.Effect<void, DataError>;
      readonly rotateWebhookToken: (task: ScopedTaskRef) => Effect.Effect<void, DataError>;
      readonly webhookDeliveries: (
        task: ScopedTaskRef,
      ) => Effect.Effect<ReadonlyArray<DataWebhookDelivery>, DataError>;
      readonly processDiagnostics: Effect.Effect<DataProcessDiagnostics, DataError>;
      readonly traceDiagnostics: Effect.Effect<DataTraceDiagnostics, DataError>;
      readonly signalProcess: (input: {
        readonly pid: number;
        readonly startTimeMs: number;
        readonly signal: ServerProcessSignal;
      }) => Effect.Effect<
        string,
        DataResourceMonitorApi.ProcessSignalError | Environments.ClientError
      >;
      readonly storageCleanupReport: Stream.Stream<DataStorageReport, DataError>;
      readonly runStorageCleanup: Effect.Effect<StorageCleanupReport, DataError>;
      readonly databaseStorage: Stream.Stream<DataDatabaseStatus, DataError>;
      readonly reclaimDatabaseSpace: Effect.Effect<void, DataError>;
    }
>()("@t3tools/web-effect/services/SettingsDataApi") {}

/** apps/web's branch pickers read refs a page at a time. */
const BRANCH_PAGE_SIZE = 100;

let commandCounter = 0;
const nextCommandId = Effect.map(Clock.currentTimeMillis, (ms) => {
  commandCounter += 1;
  // A client-generated command id.
  return CommandId.make(`settings-data-${ms}-${commandCounter}`);
});

const iso = (value: DateTime.Utc) => DateTime.formatIso(value);

function toDataProject(
  environmentId: EnvironmentId,
  project: OrchestrationProjectShell,
): DataProject {
  return {
    id: project.id,
    environmentId,
    title: project.title,
    workspaceRoot: project.workspaceRoot,
    repositoryName: project.repositoryIdentity?.name ?? null,
    faviconPath: project.faviconPath ?? null,
    projectIcon: project.projectIcon ?? null,
    pinned: Boolean(project.pinnedAt),
    archived: Boolean(project.archivedAt),
    autoPull: project.autoPull ?? false,
    defaultThreadEnvMode: project.defaultThreadEnvMode ?? null,
    defaultModelSelection: project.defaultModelSelection,
    scripts: project.scripts,
    trackedFolders: project.trackedFolders ?? [],
  };
}

type ModelChoice = { readonly instanceId: ProviderInstanceId; readonly model: string };
const driverOf = (option: DataModelOption | undefined) => option?.driver ?? option?.provider;

/**
 * The model new threads get when no default is saved, as apps/web's
 * `resolveProjectDefaultProviderModelSelection` picks it: the first driver group's healthy
 * instance (built-in instance first), else any selectable one, and that instance's default model.
 */
export function resolveAutomaticModel(models: ReadonlyArray<DataModelOption>): ModelChoice | null {
  const instances = new Map<ProviderInstanceId, Array<DataModelOption>>();
  for (const option of models) {
    const group = instances.get(option.provider);
    if (group) group.push(option);
    else instances.set(option.provider, [option]);
  }
  const groups = [...instances.values()];
  const ordered = [...new Set(groups.map((group) => driverOf(group[0])))].flatMap((driver) => {
    const bucket = groups.filter((group) => driverOf(group[0]) === driver);
    return [
      ...bucket.filter((group) => group[0]?.instanceIsDefault === true),
      ...bucket.filter((group) => group[0]?.instanceIsDefault !== true),
    ];
  });
  const pick = (candidates: ReadonlyArray<ReadonlyArray<DataModelOption>>) =>
    candidates.find((group) => group[0]?.providerHealthy !== false) ??
    candidates.find((group) => group[0]?.providerSelectable !== false);
  const firstDriver = driverOf(ordered[0]?.[0]);
  const group =
    pick(ordered.filter((entry) => driverOf(entry[0]) === firstDriver)) ?? pick(ordered);
  const model =
    group?.find((option) => option.isDefault === true && option.isCustom !== true) ??
    group?.find((option) => option.isCustom !== true) ??
    group?.[0];
  return model ? { instanceId: model.provider, model: model.model } : null;
}

/** The keybindings-file form of a resolved shortcut, so the rule can be replaced or removed. */
function shortcutKey(shortcut: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly modKey: boolean;
}): string {
  return [
    shortcut.modKey ? "mod" : null,
    shortcut.metaKey && !shortcut.modKey ? "meta" : null,
    shortcut.ctrlKey && !shortcut.modKey ? "ctrl" : null,
    shortcut.altKey ? "alt" : null,
    shortcut.shiftKey ? "shift" : null,
    shortcut.key.toLowerCase(),
  ]
    .filter((part) => part !== null)
    .join("+");
}

function dataKeybindings(
  rules: ReadonlyArray<{
    readonly command: string;
    readonly shortcut: Parameters<typeof shortcutKey>[0];
  }>,
): ReadonlyArray<DataKeybinding> {
  return rules.map((rule) => ({ command: rule.command, key: shortcutKey(rule.shortcut) }));
}

/** apps/web's `getDisplayModelName`: "GPT 6.0 Astra" from sub-provider "GPT" shows "6.0 Astra". */
function stripLeadingQualifier(value: string, qualifier: string | undefined): string {
  const trimmed = qualifier?.trim();
  if (!trimmed) return value;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}(?:\\s*[.:/-]\\s*|\\s+)`, "iu");
  return value.replace(pattern, "").trim() || value;
}

function dataModelOptions(config: ServerConfigValue): ReadonlyArray<DataModelOption> {
  return config.providers.flatMap((provider) => {
    if (!provider.enabled) return [];
    const available = provider.availability !== "unavailable";
    const usableSubProviders = new Set(
      provider.subProviders?.flatMap((sub) =>
        sub.unavailableReason === undefined ? [sub.name] : [],
      ),
    );
    const providerHealthy =
      available &&
      (provider.status === "ready" ||
        (provider.status === "warning" &&
          provider.models.some(
            (model) => model.subProvider !== undefined && usableSubProviders.has(model.subProvider),
          )));
    return provider.models.map((model) => ({
      provider: provider.instanceId,
      providerLabel: provider.displayName ?? provider.driver,
      model: model.slug,
      modelLabel: model.name,
      supportsTextGeneration: model.supportsTextGeneration !== false,
      descriptors: model.capabilities?.optionDescriptors ?? [],
      driver: provider.driver,
      providerHealthy,
      providerSelectable: available && provider.status !== "error",
      instanceIsDefault: provider.instanceId === defaultInstanceIdForDriver(provider.driver),
      isDefault: model.isDefault === true,
      isCustom: model.isCustom === true,
      ...(model.isLegacy ? { isLegacy: true } : {}),
      shortLabel: stripLeadingQualifier(
        resolveModelShortName(model, provider.driver) ?? model.name,
        model.subProvider,
      ),
    }));
  });
}

/** Puts the redacted signing secret into a webhook schedule, the one place it is unwrapped. */
export function withSigningSecret<I extends Omit<ScheduledTaskUpsertInput, "commandId">>(
  input: I,
  secret: Redacted.Redacted<string> | null,
): I {
  const schedule = input.schedule;
  if (secret === null || schedule.type !== "webhook" || !schedule.signature) return input;
  return {
    ...input,
    schedule: { ...schedule, signature: { ...schedule.signature, secret: Redacted.value(secret) } },
  };
}

function dataFileScript(script: T3ProjectFileScript): DataT3FileScripts["scripts"][number] {
  return {
    name: script.name,
    command: script.command,
    icon: script.icon ?? null,
    runOnWorktreeCreate: script.runOnWorktreeCreate === true,
    async: script.async !== false,
    runOnSettle: script.runOnSettle === true,
    stopOnSettle: script.stopOnSettle === true,
    previewUrl: script.previewUrl ?? null,
    autoOpenPreview: script.autoOpenPreview === true,
  };
}

const decodeKeybindingCommand = Schema.decodeUnknownEffect(KeybindingCommand);

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const getClient = rpc.client;

  const configState = (yield* ServerConfig.ServerConfig).config;

  const settings: Stream.Stream<DataServerSettings> = configState.pipe(
    ServerConfig.selectConfig(["settings"], (config) =>
      Struct.pick(config.settings, DATA_SETTINGS_KEYS),
    ),
  );

  const providerModels = configState.pipe(
    Stream.runHead,
    Effect.map(Option.match({ onNone: () => [], onSome: dataModelOptions })),
  );

  const updateSettings = Effect.fn("SettingsDataApi.updateSettings")(function* (
    patch: DataSettingsPatch,
  ) {
    const client = yield* getClient;
    const next = yield* client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "updateSettings", cause }),
      ),
    );
    return Struct.pick(next, DATA_SETTINGS_KEYS);
  });

  const archiveSnapshot = Effect.gen(function* () {
    const client = yield* getClient;
    const snapshot = yield* client[ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]({}).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "archiveSnapshot", cause }),
      ),
    );
    const environmentId = yield* rpc.environmentId;
    return {
      projects: snapshot.projects.map((project) => toDataProject(environmentId, project)),
      threads: snapshot.threads.map((thread): ArchivedThreadRow => ({
        id: thread.id,
        environmentId,
        projectId: thread.projectId,
        title: thread.title,
        archivedAt: iso(thread.archivedAt ?? thread.createdAt),
        createdAt: iso(thread.createdAt),
      })),
    } satisfies DataArchiveSnapshot;
  });

  const dispatchThread = (
    type: "thread.unarchive" | "thread.delete",
    operation: "unarchiveThread" | "deleteThread",
  ) =>
    Effect.fn(`SettingsDataApi.${type}`)(function* ({ threadId }: ScopedThreadRef) {
      const client = yield* getClient;
      const commandId = yield* nextCommandId;
      yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type,
        commandId,
        threadId,
      }).pipe(
        Effect.mapError(
          (cause) => new SettingsDataRequestError({ operation, entityId: threadId, cause }),
        ),
      );
    });

  const createProject = Effect.fn("SettingsDataApi.createProject")(function* (name: string) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.projectsCreateNew]({ name: name.trim() }).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "createProject", cause }),
      ),
    );
    return result.projectId;
  });

  const addProject = Effect.fn("SettingsDataApi.addProject")(function* (input: {
    readonly title: string;
    readonly workspaceRoot: string;
  }) {
    const client = yield* getClient;
    const commandId = yield* nextCommandId;
    // The client mints a new project's id.
    const projectId = ProjectId.make(`project-${commandId}`);
    const project = yield* client[WS_METHODS.projectsMutate]({
      type: "project.create",
      commandId,
      projectId,
      title: input.title.trim(),
      workspaceRoot: input.workspaceRoot.trim(),
    }).pipe(
      Effect.mapError((cause) => new SettingsDataRequestError({ operation: "addProject", cause })),
    );
    return project.id;
  });

  const cloneProject = Effect.fn("SettingsDataApi.cloneProject")(function* (input: {
    readonly title: string;
    readonly remoteUrl: string;
    readonly destinationPath: string;
  }) {
    const client = yield* getClient;
    const commandId = yield* nextCommandId;
    const now = yield* DateTime.now;
    const result = yield* client[WS_METHODS.projectCloneStart]({
      // The client mints a new project's id.
      projectId: ProjectId.make(`project-${commandId}`),
      title: input.title.trim(),
      createdAt: DateTime.formatIso(now),
      remoteUrl: input.remoteUrl.trim(),
      destinationPath: input.destinationPath.trim(),
    }).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "cloneProject", cause }),
      ),
    );
    return result.projectId;
  });

  const updateProject = Effect.fn("SettingsDataApi.updateProject")(function* (
    input: DataProjectUpdate,
  ) {
    const client = yield* getClient;
    const commandId = yield* nextCommandId;
    const { projectId, environmentId: _environmentId, ...fields } = input;
    yield* client[WS_METHODS.projectsMutate]({
      type: "project.update",
      commandId,
      projectId,
      ...fields,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "updateProject", entityId: projectId, cause }),
      ),
    );
  });

  const deleteProject = Effect.fn("SettingsDataApi.deleteProject")(function* ({
    projectId,
  }: ScopedProjectRef) {
    const client = yield* getClient;
    const commandId = yield* nextCommandId;
    yield* client[WS_METHODS.projectsMutate]({
      type: "project.delete",
      commandId,
      projectId,
      force: true,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "deleteProject", entityId: projectId, cause }),
      ),
    );
  });

  const scheduledTasks: Stream.Stream<DataScheduledTasks, DataError> = Stream.unwrap(
    Effect.all([getClient, rpc.environmentId]).pipe(
      Effect.map(([client, environmentId]) =>
        client[WS_METHODS.scheduledTasksSubscribe]({}).pipe(
          Stream.map((result) => ({
            tasks: result.tasks.map((task) => ({ ...task, environmentId })),
            timeZone: result.timeZone ?? null,
          })),
          Stream.mapError(
            (cause) => new SettingsDataRequestError({ operation: "scheduledTasks", cause }),
          ),
        ),
      ),
    ),
  );

  const upsertScheduledTask = Effect.fn("SettingsDataApi.upsertScheduledTask")(function* (
    {
      environmentId: _environmentId,
      ...input
    }: Omit<ScheduledTaskUpsertInput, "commandId"> & {
      readonly environmentId: EnvironmentId;
    },
    secret: Redacted.Redacted<string> | null,
  ) {
    const client = yield* getClient;
    const commandId = yield* nextCommandId;
    yield* client[WS_METHODS.scheduledTasksUpsert]({
      ...withSigningSecret(input, secret),
      commandId,
    }).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "upsertScheduledTask", cause }),
      ),
    );
  });

  const webhookDelivery = Effect.fn("SettingsDataApi.webhookDelivery")(function* (input: {
    readonly task: ScopedTaskRef;
    readonly deliveryId: ScheduledTaskWebhookDeliveryId;
  }) {
    const client = yield* getClient;
    const { delivery } = yield* client[WS_METHODS.scheduledTasksGetWebhookDelivery]({
      id: input.task.taskId,
      deliveryId: input.deliveryId,
      acceptAnyOutcome: true,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({
            operation: "webhookDelivery",
            entityId: input.task.taskId,
            cause,
          }),
      ),
    );
    return {
      id: delivery.id,
      receivedAt: delivery.receivedAt,
      method: delivery.method,
      outcome: delivery.outcome,
      signatureVerified: delivery.signatureVerified,
      pendingWindow: delivery.pendingWindow === true,
      missingFields: delivery.missingFields,
      error: delivery.error,
      query: delivery.query,
      headers: delivery.headers,
      body: delivery.body,
      bodyTruncated: delivery.bodyTruncated,
      renderedPrompt: delivery.renderedPrompt,
    } satisfies DataWebhookDeliveryDetail;
  });

  const searchThreads = Effect.fn("SettingsDataApi.searchThreads")(function* (input: {
    readonly query: string;
    readonly projectId: ProjectId | null;
  }) {
    if (input.query.trim().length < 2) return [];
    const client = yield* getClient;
    const result = yield* client[ORCHESTRATION_V2_WS_METHODS.searchThreads]({
      query: input.query.trim(),
      limit: 20,
      titlesOnly: true,
      ...(input.projectId ? { projectIds: [input.projectId] } : {}),
    }).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "searchThreads", cause }),
      ),
    );
    const shells = new Map((result.threads ?? []).map((thread) => [thread.id, thread]));
    const environmentId = yield* rpc.environmentId;
    return result.matches.map((match): DataThreadHit => ({
      id: match.threadId,
      environmentId,
      projectId: match.projectId,
      title: shells.get(match.threadId)?.title || match.snippet,
    }));
  });

  const listBranches = Effect.fn("SettingsDataApi.listBranches")(function* (input: {
    readonly cwd: string;
    readonly query: string;
  }) {
    const client = yield* getClient;
    const query = input.query.trim();
    const result = yield* client[WS_METHODS.vcsListRefs]({
      cwd: input.cwd,
      limit: BRANCH_PAGE_SIZE,
      ...(query ? { query } : {}),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "listBranches", cwd: input.cwd, cause }),
      ),
    );
    return {
      refs: result.refs.map((ref): DataBranch => ({
        name: ref.name,
        isRemote: ref.isRemote ?? false,
        isDefault: ref.isDefault,
        current: ref.current,
        worktreePath: ref.worktreePath,
      })),
      totalCount: result.totalCount,
    } satisfies DataBranchPage;
  });

  const searchImages = Effect.fn("SettingsDataApi.searchImages")(function* (input: {
    readonly cwd: string;
    readonly query: string;
  }) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.projectsSearchEntries]({
      cwd: input.cwd,
      query: input.query.trim(),
      limit: 40,
      kind: "file",
      imageOnly: true,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "searchImages", cwd: input.cwd, cause }),
      ),
    );
    return result.entries.map((entry) => entry.path);
  });

  const projectFileScripts = Effect.fn("SettingsDataApi.projectFileScripts")(function* (
    cwd: string,
  ) {
    const client = yield* getClient;
    const file = yield* client[WS_METHODS.projectsReadFile]({
      cwd,
      relativePath: T3_PROJECT_FILE_NAME,
      allowMissing: true,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "projectFileScripts", cwd: cwd, cause }),
      ),
    );
    if (file.exists === false || file.truncated) return { status: "missing", scripts: [] } as const;
    const parsed = parseT3ProjectFile(file.contents);
    return parsed === null
      ? ({ status: "invalid", scripts: [] } as const)
      : ({ status: "valid", scripts: (parsed.scripts ?? []).map(dataFileScript) } as const);
  });

  const keybindings = configState.pipe(
    ServerConfig.selectConfig(["keybindings"], (config) => dataKeybindings(config.keybindings)),
  );

  const setScriptShortcut = Effect.fn("SettingsDataApi.setScriptShortcut")(function* (input: {
    readonly scriptId: string;
    readonly key: string | null;
    readonly previousKey: string | null;
  }) {
    const client = yield* getClient;
    const command = yield* decodeKeybindingCommand(`script.${input.scriptId}.run`).pipe(
      Effect.mapError(
        (cause) => new ScriptShortcutUnsupportedError({ scriptId: input.scriptId, cause }),
      ),
    );
    if (input.key === null) {
      if (input.previousKey === null) return;
      yield* client[WS_METHODS.serverRemoveKeybinding]({ key: input.previousKey, command }).pipe(
        Effect.mapError(
          (cause) => new SettingsDataRequestError({ operation: "removeScriptShortcut", cause }),
        ),
      );
      return;
    }
    yield* client[WS_METHODS.serverUpsertKeybinding]({
      key: input.key,
      command,
      ...(input.previousKey === null ? {} : { replace: { key: input.previousKey, command } }),
    }).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "saveScriptShortcut", cause }),
      ),
    );
  });

  const layoutCommands = Effect.fn("SettingsDataApi.layoutCommands")(function* ({
    projectId,
  }: ScopedProjectRef) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.workspaceLayoutCommands]({ projectId }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "layoutCommands", entityId: projectId, cause }),
      ),
    );
    return result.commands;
  });

  const approveLayoutCommand = Effect.fn("SettingsDataApi.approveLayoutCommand")(function* (input: {
    readonly project: ScopedProjectRef;
    readonly kind: WorktreeLayoutCommand["kind"];
    readonly command: string | null;
  }) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.workspaceApproveLayoutCommands]({
      projectId: input.project.projectId,
      approvals: [{ kind: input.kind, command: input.command }],
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({
            operation: input.command === null ? "revokeLayoutCommand" : "approveLayoutCommand",
            entityId: input.project.projectId,
            cause,
          }),
      ),
    );
    return result.commands;
  });

  const resourceHistory = Effect.fn("SettingsDataApi.resourceHistory")(function* (input: {
    readonly windowMs: number;
    readonly bucketMs: number;
  }) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.serverGetProcessResourceHistory](input).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "resourceHistory", cause }),
      ),
    );
    return {
      readAt: iso(result.readAt),
      windowMs: result.windowMs,
      bucketMs: result.bucketMs,
      sampleIntervalMs: result.sampleIntervalMs,
      sampleCount: result.retainedSampleCount,
      totalCpuSeconds: result.totalCpuSecondsApprox,
      buckets: result.buckets.map((bucket) => ({
        startedAt: iso(bucket.startedAt),
        avgCpuPercent: bucket.avgCpuPercent,
        maxCpuPercent: bucket.maxCpuPercent,
        maxRssBytes: bucket.maxRssBytes,
      })),
      processes: result.topProcesses.map((process) => ({
        key: process.processKey,
        pid: process.pid,
        command: process.command,
        depth: process.depth,
        isServerRoot: process.isServerRoot,
        currentCpuPercent: process.currentCpuPercent,
        avgCpuPercent: process.avgCpuPercent,
        maxCpuPercent: process.maxCpuPercent,
        cpuSeconds: process.cpuSecondsApprox,
        maxRssBytes: process.maxRssBytes,
      })),
      error: Option.match(result.error, { onNone: () => null, onSome: (e) => e.message }),
    } satisfies DataResourceHistory;
  });

  const setScheduledTaskEnabled = Effect.fn("SettingsDataApi.setScheduledTaskEnabled")(
    function* (input: { readonly task: ScopedTaskRef; readonly enabled: boolean }) {
      const client = yield* getClient;
      yield* client[WS_METHODS.scheduledTasksSetEnabled]({
        id: input.task.taskId,
        enabled: input.enabled,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new SettingsDataRequestError({
              operation: "setScheduledTaskEnabled",
              entityId: input.task.taskId,
              cause,
            }),
        ),
      );
    },
  );

  const runScheduledTaskNow = Effect.fn("SettingsDataApi.runScheduledTaskNow")(function* ({
    taskId: id,
  }: ScopedTaskRef) {
    const client = yield* getClient;
    yield* client[WS_METHODS.scheduledTasksRunNow]({ id }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "runScheduledTaskNow", entityId: id, cause }),
      ),
    );
  });

  const deleteScheduledTask = Effect.fn("SettingsDataApi.deleteScheduledTask")(function* ({
    taskId: id,
  }: ScopedTaskRef) {
    const client = yield* getClient;
    yield* client[WS_METHODS.scheduledTasksDelete]({ id }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "deleteScheduledTask", entityId: id, cause }),
      ),
    );
  });

  const rotateWebhookToken = Effect.fn("SettingsDataApi.rotateWebhookToken")(function* ({
    taskId: id,
  }: ScopedTaskRef) {
    const client = yield* getClient;
    yield* client[WS_METHODS.scheduledTasksRotateWebhookToken]({ id }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "rotateWebhookToken", entityId: id, cause }),
      ),
    );
  });

  const webhookDeliveries = Effect.fn("SettingsDataApi.webhookDeliveries")(function* ({
    taskId,
  }: ScopedTaskRef) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.scheduledTasksListWebhookDeliveries]({
      id: taskId,
      acceptAnyOutcome: true,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SettingsDataRequestError({ operation: "webhookDeliveries", entityId: taskId, cause }),
      ),
    );
    return result.deliveries.map((delivery): DataWebhookDelivery => ({
      id: delivery.id,
      receivedAt: delivery.receivedAt,
      outcome: delivery.outcome,
      method: delivery.method,
      signatureVerified: delivery.signatureVerified,
      error: delivery.error,
    }));
  });

  const processDiagnostics = Effect.gen(function* () {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.serverGetProcessDiagnostics]({}).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "processDiagnostics", cause }),
      ),
    );
    return {
      serverPid: result.serverPid,
      readAt: iso(result.readAt),
      processCount: result.processCount,
      totalRssBytes: result.totalRssBytes,
      totalCpuPercent: result.totalCpuPercent,
      processes: result.processes.map((process) => ({
        pid: process.pid,
        startTimeMs: process.startTimeMs,
        ppid: process.ppid,
        status: process.status,
        cpuPercent: process.cpuPercent,
        rssBytes: process.rssBytes,
        elapsed: process.elapsed,
        command: process.command,
        depth: process.depth,
      })),
      error: Option.match(result.error, { onNone: () => null, onSome: (e) => e.message }),
    } satisfies DataProcessDiagnostics;
  });

  const traceDiagnostics = Effect.gen(function* () {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.serverGetTraceDiagnostics]({}).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "traceDiagnostics", cause }),
      ),
    );
    return {
      traceFilePath: result.traceFilePath,
      readAt: iso(result.readAt),
      recordCount: result.recordCount,
      parseErrorCount: result.parseErrorCount,
      failureCount: result.failureCount,
      slowSpanCount: result.slowSpanCount,
      slowSpanThresholdMs: result.slowSpanThresholdMs,
      topSpans: result.topSpansByCount.map((span) => ({
        name: span.name,
        count: span.count,
        failureCount: span.failureCount,
        averageDurationMs: span.averageDurationMs,
        maxDurationMs: span.maxDurationMs,
      })),
      slowestSpans: result.slowestSpans.map((span) => ({
        name: span.name,
        durationMs: span.durationMs,
        endedAt: iso(span.endedAt),
        traceId: span.traceId,
      })),
      commonFailures: result.commonFailures.map((failure) => ({
        name: failure.name,
        cause: failure.cause,
        count: failure.count,
        lastSeenAt: iso(failure.lastSeenAt),
      })),
      latestFailures: result.latestFailures.map((failure) => ({
        name: failure.name,
        cause: failure.cause,
        durationMs: failure.durationMs,
        endedAt: iso(failure.endedAt),
      })),
      logs: result.latestWarningAndErrorLogs.map((log) => ({
        spanName: log.spanName,
        traceId: log.traceId,
        level: log.level,
        message: log.message,
        seenAt: iso(log.seenAt),
      })),
      error: Option.match(result.error, { onNone: () => null, onSome: (e) => e.message }),
    } satisfies DataTraceDiagnostics;
  });

  const signalProcess = Effect.fn("SettingsDataApi.signalProcess")(function* (input: {
    readonly pid: number;
    readonly startTimeMs: number;
    readonly signal: ServerProcessSignal;
  }) {
    const client = yield* getClient;
    const result = yield* client[WS_METHODS.serverSignalProcess](input).pipe(
      Effect.mapError(
        (cause) =>
          new DataResourceMonitorApi.ProcessSignalError({
            pid: input.pid,
            signal: input.signal,
            cause,
          }),
      ),
    );
    return result.signaled
      ? asText(msg`Sent ${{ signal: input.signal }} to process ${{ pid: input.pid }}.`)
      : Option.getOrElse(result.message, () => msg("Process already exited"));
  });

  const storageCleanupReport: Stream.Stream<DataStorageReport, DataError> = Stream.unwrap(
    Effect.map(getClient, (client) =>
      client[WS_METHODS.serverGetStorageCleanupReport]({}).pipe(
        Stream.mapError(
          (cause) => new SettingsDataRequestError({ operation: "storageCleanupReport", cause }),
        ),
      ),
    ),
  );

  const runStorageCleanup = Effect.gen(function* () {
    const client = yield* getClient;
    return yield* client[WS_METHODS.serverRunStorageCleanup]({}).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "runStorageCleanup", cause }),
      ),
    );
  });

  const databaseStorage: Stream.Stream<DataDatabaseStatus, DataError> = Stream.unwrap(
    Effect.map(getClient, (client) =>
      client[WS_METHODS.serverGetDatabaseStorage]({}).pipe(
        Stream.mapError(
          (cause) => new SettingsDataRequestError({ operation: "databaseStorage", cause }),
        ),
      ),
    ),
  );

  const reclaimDatabaseSpace = Effect.gen(function* () {
    const client = yield* getClient;
    yield* client[WS_METHODS.serverReclaimDatabaseSpace]({}).pipe(
      Effect.mapError(
        (cause) => new SettingsDataRequestError({ operation: "reclaimDatabaseSpace", cause }),
      ),
    );
  });

  return {
    settings,
    providerModels,
    updateSettings,
    archiveSnapshot,
    unarchiveThread: dispatchThread("thread.unarchive", "unarchiveThread"),
    deleteThread: dispatchThread("thread.delete", "deleteThread"),
    createProject,
    addProject,
    cloneProject,
    updateProject,
    deleteProject,
    scheduledTasks,
    upsertScheduledTask,
    setScheduledTaskEnabled,
    runScheduledTaskNow,
    deleteScheduledTask,
    rotateWebhookToken,
    webhookDeliveries,
    processDiagnostics,
    traceDiagnostics,
    signalProcess,
    storageCleanupReport,
    runStorageCleanup,
    databaseStorage,
    reclaimDatabaseSpace,
    webhookDelivery,
    searchThreads,
    listBranches,
    searchImages,
    projectFileScripts,
    keybindings,
    setScriptShortcut,
    layoutCommands,
    approveLayoutCommand,
    resourceHistory,
    ...(yield* DataResourceMonitorApi.make),
    ...(yield* DataProjectFoldersApi.make),
  } satisfies SettingsDataApi["Service"];
});

export const layer = Layer.effect(SettingsDataApi, make);

const MEMORY_TIMESTAMP = "2026-11-25T22:00:00.000Z";

// The memory server mints its projects' ids.
const memoryProjectId = (n: number) => ProjectId.make(`proj-${n}`);

/** Seeds are the memory environment's own rows; it fills in their `environmentId`. */
export interface SettingsDataMemorySeed {
  readonly settings?: Partial<DataServerSettings>;
  readonly projects?: ReadonlyArray<Omit<DataProject, "environmentId">>;
  readonly archivedThreads?: ReadonlyArray<Omit<ArchivedThreadRow, "environmentId">>;
  readonly scheduledTasks?: ReadonlyArray<ScheduledTask>;
  readonly models?: ReadonlyArray<DataModelOption>;
  readonly threads?: ReadonlyArray<Omit<DataThreadHit, "environmentId">>;
  readonly layoutCommands?: ReadonlyArray<WorktreeLayoutCommand>;
}

const MEMORY_MODELS: ReadonlyArray<DataModelOption> = [
  {
    // Memory fixture: the server names its provider instances.
    provider: ProviderInstanceId.make("codex"),
    providerLabel: "Codex",
    model: "gpt-5.5",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture; the server sends these labels
    modelLabel: "GPT-5.5",
    supportsTextGeneration: true,
    descriptors: [
      {
        id: "reasoningEffort",
        // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture; the server sends these labels
        label: "Reasoning",
        type: "select",
        options: [
          // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture; the server sends these labels
          { id: "low", label: "Low" },
          // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture; the server sends these labels
          { id: "medium", label: "Medium", isDefault: true },
          // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture; the server sends these labels
          { id: "high", label: "High" },
        ],
      },
      // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture; the server sends these labels
      { id: "fastMode", label: "Fast mode", type: "boolean" },
    ],
  },
  {
    // Memory fixture: the server names its provider instances.
    provider: ProviderInstanceId.make("claudeAgent"),
    providerLabel: "Claude",
    model: "claude-haiku",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture; the server sends these labels
    modelLabel: "Claude Haiku",
    supportsTextGeneration: true,
    descriptors: [],
  },
];

export const MEMORY_DATA_PROJECT: DataProject = {
  // The memory environment's project; fixtures mint its id.
  id: ProjectId.make("proj-1"),
  environmentId: memoryEnvironmentId,
  title: "codething-mvp",
  workspaceRoot: "/workspace/codething-mvp",
  repositoryName: "codething-mvp",
  faviconPath: null,
  projectIcon: null,
  pinned: false,
  archived: false,
  autoPull: false,
  defaultThreadEnvMode: null,
  defaultModelSelection: null,
  scripts: [],
  trackedFolders: [],
};

/** In-memory SettingsDataApi for play tests; writes are reflected in later reads and streams. */
export function makeMemory(seed?: SettingsDataMemorySeed) {
  return Layer.effect(
    SettingsDataApi,
    Effect.gen(function* () {
      const settingsRef = yield* SubscriptionRef.make<DataServerSettings>({
        ...DEFAULT_DATA_SETTINGS,
        ...seed?.settings,
      });
      const environmentId = memoryEnvironmentId;
      const projectsRef = yield* Ref.make<ReadonlyArray<DataProject>>(
        seed?.projects?.map((project) => ({ ...project, environmentId })) ?? [MEMORY_DATA_PROJECT],
      );
      const archivedRef = yield* Ref.make<ReadonlyArray<ArchivedThreadRow>>(
        seed?.archivedThreads?.map((thread) => ({ ...thread, environmentId })) ?? [],
      );
      const tasksRef = yield* SubscriptionRef.make<DataScheduledTasks>({
        tasks: (seed?.scheduledTasks ?? []).map((task) => ({ ...task, environmentId })),
        timeZone: "UTC",
      });
      const reportRef = yield* SubscriptionRef.make<DataStorageReport>(null);
      const keybindingsRef = yield* SubscriptionRef.make<ReadonlyArray<DataKeybinding>>([]);
      const layoutRef = yield* Ref.make<ReadonlyArray<WorktreeLayoutCommand>>(
        seed?.layoutCommands ?? [],
      );

      const updateProject = (input: DataProjectUpdate) =>
        Ref.update(projectsRef, (projects) =>
          projects.map((project) =>
            project.id === input.projectId
              ? {
                  ...project,
                  ...(input.title !== undefined ? { title: input.title } : {}),
                  ...(input.projectIcon !== undefined ? { projectIcon: input.projectIcon } : {}),
                  ...(input.faviconPath !== undefined ? { faviconPath: input.faviconPath } : {}),
                  ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
                  ...(input.archived !== undefined ? { archived: input.archived } : {}),
                  ...(input.autoPull !== undefined ? { autoPull: input.autoPull } : {}),
                  ...(input.defaultThreadEnvMode !== undefined
                    ? { defaultThreadEnvMode: input.defaultThreadEnvMode }
                    : {}),
                  ...(input.scripts !== undefined ? { scripts: input.scripts } : {}),
                  ...(input.defaultModelSelection !== undefined
                    ? { defaultModelSelection: input.defaultModelSelection }
                    : {}),
                  trackedFolders: [
                    ...project.trackedFolders.filter(
                      (folder) => !input.untrackFolders?.includes(folder.path),
                    ),
                    ...(input.trackFolders ?? []),
                  ],
                }
              : project,
          ),
        );

      const updateTasks = (
        f: (tasks: ReadonlyArray<DataScheduledTask>) => ReadonlyArray<DataScheduledTask>,
      ) => SubscriptionRef.update(tasksRef, (state) => ({ ...state, tasks: f(state.tasks) }));

      return {
        settings: SubscriptionRef.changes(settingsRef),
        providerModels: Effect.succeed(seed?.models ?? MEMORY_MODELS),
        updateSettings: (patch) =>
          SubscriptionRef.updateAndGet(settingsRef, (current) =>
            applyDataSettingsPatch(current, patch),
          ),
        archiveSnapshot: Effect.map(
          Effect.all([Ref.get(projectsRef), Ref.get(archivedRef)]),
          ([projects, threads]) => ({ projects, threads }),
        ),
        unarchiveThread: ({ threadId }) =>
          Ref.update(archivedRef, (rows) => rows.filter((row) => row.id !== threadId)),
        deleteThread: ({ threadId }) =>
          Ref.update(archivedRef, (rows) => rows.filter((row) => row.id !== threadId)),
        createProject: Effect.fn("SettingsDataApiMemory.createProject")(function* (name: string) {
          const id = memoryProjectId((yield* Ref.get(projectsRef)).length + 1);
          yield* Ref.update(projectsRef, (projects) => [
            ...projects,
            { ...MEMORY_DATA_PROJECT, id, title: name, workspaceRoot: `/workspace/${name}` },
          ]);
          return id;
        }),
        addProject: Effect.fn("SettingsDataApiMemory.addProject")(function* (input: {
          readonly title: string;
          readonly workspaceRoot: string;
        }) {
          const id = memoryProjectId((yield* Ref.get(projectsRef)).length + 1);
          yield* Ref.update(projectsRef, (projects) => [
            ...projects,
            { ...MEMORY_DATA_PROJECT, id, title: input.title, workspaceRoot: input.workspaceRoot },
          ]);
          return id;
        }),
        cloneProject: Effect.fn("SettingsDataApiMemory.cloneProject")(function* (input: {
          readonly title: string;
          readonly remoteUrl: string;
          readonly destinationPath: string;
        }) {
          const id = memoryProjectId((yield* Ref.get(projectsRef)).length + 1);
          yield* Ref.update(projectsRef, (projects) => [
            ...projects,
            {
              ...MEMORY_DATA_PROJECT,
              id,
              title: input.title,
              workspaceRoot: input.destinationPath,
            },
          ]);
          return id;
        }),
        updateProject,
        deleteProject: ({ projectId }) =>
          Ref.update(projectsRef, (projects) => projects.filter((p) => p.id !== projectId)),
        scheduledTasks: SubscriptionRef.changes(tasksRef),
        upsertScheduledTask: (input, secret) =>
          updateTasks((tasks) => {
            const existing = tasks.find((task) => task.id === input.id);
            const upsert = input.schedule;
            const schedule =
              upsert.type === "webhook"
                ? {
                    type: "webhook" as const,
                    signature: upsert.signature
                      ? {
                          header: upsert.signature.header,
                          encoding: upsert.signature.encoding,
                          prefix: upsert.signature.prefix,
                        }
                      : null,
                    ...(upsert.filters ? { filters: upsert.filters } : {}),
                    ...(upsert.dedupe ? { dedupe: upsert.dedupe } : {}),
                    ...(upsert.maxDeliveryAgeMinutes !== undefined
                      ? { maxDeliveryAgeMinutes: upsert.maxDeliveryAgeMinutes }
                      : {}),
                  }
                : upsert;
            const next: DataScheduledTask = {
              ...(existing ?? {
                createdBy: "user",
                creationSource: "web",
                createdAt: MEMORY_TIMESTAMP,
                nextRunAt: null,
                lastRunAt: null,
                lastRunStatus: "never",
                lastRunError: null,
                runCount: 0,
                threadId: null,
              }),
              // The memory server mints a new task's id.
              id: input.id ?? ScheduledTaskId.make(`task-${tasks.length + 1}`),
              title: input.title,
              prompt: input.prompt,
              enabled: input.enabled,
              schedule,
              projectId: input.projectId,
              threadId: input.unbindThread ? null : (input.threadId ?? existing?.threadId ?? null),
              ...(input.threadMode ? { threadMode: input.threadMode } : {}),
              workspaceStrategy: input.workspaceStrategy,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              updatedAt: MEMORY_TIMESTAMP,
              ...(upsert.type === "webhook"
                ? {
                    webhook: {
                      path: `/hooks/${input.id ?? tasks.length + 1}`,
                      url: null,
                      hasSecret:
                        upsert.signature != null &&
                        (secret !== null || existing?.webhook?.hasSecret === true),
                    },
                  }
                : {}),
              environmentId,
            } as DataScheduledTask;
            return existing
              ? tasks.map((task) => (task.id === next.id ? next : task))
              : [...tasks, next];
          }),
        setScheduledTaskEnabled: ({ task: { taskId }, enabled }) =>
          updateTasks((tasks) =>
            tasks.map((task) => (task.id === taskId ? { ...task, enabled } : task)),
          ),
        runScheduledTaskNow: ({ taskId }) =>
          updateTasks((tasks) =>
            tasks.map((task) =>
              task.id === taskId
                ? {
                    ...task,
                    lastRunStatus: "succeeded" as const,
                    lastRunAt: MEMORY_TIMESTAMP,
                    runCount: task.runCount + 1,
                  }
                : task,
            ),
          ),
        deleteScheduledTask: ({ taskId }) =>
          updateTasks((tasks) => tasks.filter((task) => task.id !== taskId)),
        rotateWebhookToken: () => Effect.void,
        webhookDeliveries: ({ taskId }) =>
          Effect.map(SubscriptionRef.get(tasksRef), (state) =>
            state.tasks.some((task) => task.id === taskId && task.schedule.type === "webhook")
              ? [
                  {
                    // The memory server mints its delivery's id.
                    id: ScheduledTaskWebhookDeliveryId.make("delivery-1"),
                    receivedAt: MEMORY_TIMESTAMP,
                    outcome: "accepted",
                    method: "POST",
                    signatureVerified: true,
                    error: null,
                  },
                ]
              : [],
          ),
        processDiagnostics: Effect.succeed({
          serverPid: 4242,
          readAt: MEMORY_TIMESTAMP,
          processCount: 1,
          totalRssBytes: 256 * 1024 ** 2,
          totalCpuPercent: 3.5,
          processes: [
            {
              pid: 4243,
              startTimeMs: 1,
              ppid: 4242,
              status: "S",
              cpuPercent: 3.5,
              rssBytes: 256 * 1024 ** 2,
              elapsed: "01:00",
              command: "node codex app-server",
              depth: 0,
            },
          ],
          error: null,
        }),
        traceDiagnostics: Effect.succeed({
          traceFilePath: "/home/user/.t3/userdata/logs/server.trace.ndjson",
          readAt: MEMORY_TIMESTAMP,
          recordCount: 120,
          parseErrorCount: 0,
          failureCount: 1,
          slowSpanCount: 2,
          slowSpanThresholdMs: 1000,
          topSpans: [
            {
              name: "ws.request",
              count: 100,
              failureCount: 1,
              averageDurationMs: 12,
              maxDurationMs: 900,
            },
          ],
          slowestSpans: [],
          commonFailures: [],
          latestFailures: [
            {
              name: "ws.request",
              cause: "Timed out",
              durationMs: 900,
              endedAt: MEMORY_TIMESTAMP,
            },
          ],
          logs: [],
          error: null,
        }),
        signalProcess: (input) =>
          Effect.succeed(
            asText(msg`Sent ${{ signal: input.signal }} to process ${{ pid: input.pid }}.`),
          ),
        storageCleanupReport: SubscriptionRef.changes(reportRef),
        runStorageCleanup: Effect.gen(function* () {
          const report: StorageCleanupReport = {
            trigger: "manual",
            startedAt: MEMORY_TIMESTAMP,
            finishedAt: MEMORY_TIMESTAMP,
            entries: [],
            counts: { removed: 0, kept: 0, failed: 0 },
            omittedCount: 0,
            bytesFreed: 0,
          };
          yield* SubscriptionRef.set(reportRef, report);
          return report;
        }),
        databaseStorage: Stream.make(null),
        reclaimDatabaseSpace: Effect.void,
        webhookDelivery: ({ deliveryId }) =>
          Effect.succeed({
            id: deliveryId,
            receivedAt: MEMORY_TIMESTAMP,
            method: "POST",
            outcome: "accepted",
            signatureVerified: true,
            pendingWindow: false,
            missingFields: [],
            error: null,
            query: "",
            headers: { "content-type": "application/json" },
            body: '{"action":"opened"}',
            bodyTruncated: false,
            renderedPrompt: "Handle this webhook",
          }),
        searchThreads: ({ query }) =>
          Effect.succeed(
            (seed?.threads ?? [])
              .filter((thread) => thread.title.toLowerCase().includes(query.trim().toLowerCase()))
              .map((thread) => ({ ...thread, environmentId })),
          ),
        listBranches: () =>
          Effect.succeed({
            refs: [
              { name: "main", isRemote: false, isDefault: true, current: true, worktreePath: null },
              {
                name: "origin/main",
                isRemote: true,
                isDefault: false,
                current: false,
                worktreePath: null,
              },
            ],
            totalCount: 2,
          }),
        searchImages: ({ query }) =>
          Effect.succeed(
            ["public/favicon.svg", "assets/logo.png"].filter((path) => path.includes(query.trim())),
          ),
        projectFileScripts: () =>
          Effect.succeed({
            status: "valid" as const,
            scripts: [
              {
                name: "Install",
                command: "bun install",
                icon: "configure",
                runOnWorktreeCreate: true,
                async: true,
                runOnSettle: false,
                stopOnSettle: false,
                previewUrl: null,
                autoOpenPreview: false,
              },
            ],
          }),
        keybindings: SubscriptionRef.changes(keybindingsRef),
        setScriptShortcut: ({ scriptId, key }) =>
          SubscriptionRef.update(keybindingsRef, (rules) => [
            ...rules.filter((rule) => rule.command !== `script.${scriptId}.run`),
            ...(key === null ? [] : [{ command: `script.${scriptId}.run`, key }]),
          ]),
        layoutCommands: () => Ref.get(layoutRef),
        approveLayoutCommand: ({ kind, command }) =>
          Ref.updateAndGet(layoutRef, (commands) =>
            commands.map((entry) =>
              entry.kind === kind ? { ...entry, approved: command !== null } : entry,
            ),
          ),
        resourceHistory: ({ windowMs, bucketMs }) =>
          Effect.succeed({
            readAt: MEMORY_TIMESTAMP,
            windowMs,
            bucketMs,
            sampleIntervalMs: 10_000,
            sampleCount: 6,
            totalCpuSeconds: 42,
            buckets: [10, 30, 20].map((cpu, index) => ({
              startedAt: MEMORY_TIMESTAMP,
              avgCpuPercent: cpu,
              maxCpuPercent: cpu + 5 + index,
              maxRssBytes: 200 * 1024 ** 2,
            })),
            processes: [
              {
                key: "4243",
                pid: 4243,
                command: "node codex app-server",
                depth: 0,
                isServerRoot: false,
                currentCpuPercent: 3,
                avgCpuPercent: 12,
                maxCpuPercent: 40,
                cpuSeconds: 30,
                maxRssBytes: 256 * 1024 ** 2,
              },
            ],
            error: null,
          }),
        ...DataResourceMonitorApi.memory,
        ...DataProjectFoldersApi.makeMemory((projectId) =>
          Ref.get(projectsRef).pipe(
            Effect.map(
              (projects) =>
                projects.find((project) => project.id === projectId)?.trackedFolders ?? [],
            ),
          ),
        ),
      } satisfies SettingsDataApi["Service"];
    }),
  );
}

export const layerMemory = makeMemory();
