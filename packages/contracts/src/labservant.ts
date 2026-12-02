import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  EnvironmentAuthorizationError,
  type AuthEnvironmentScope,
} from "./auth.ts";
import { IsoDateTime, NonNegativeInt, TrimmedString } from "./baseSchemas.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

const flag = (value: boolean) =>
  Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(value)));
const text = TrimmedString.check(Schema.isMaxLength(1024)).pipe(
  Schema.withDecodingDefault(Effect.succeed("")),
);

export const LabServantCloneProfile = Schema.Literals(["development", "full"]);
export type LabServantCloneProfile = typeof LabServantCloneProfile.Type;

/** The browser LabServant opens sites in on the server's Mac; `default` is the system's. */
export const LabServantBrowser = Schema.Literals([
  "default",
  "chrome",
  "safari",
  "firefox",
  "arc",
  "edge",
  "brave",
]);
export type LabServantBrowser = typeof LabServantBrowser.Type;

/** Machine settings for LabServant. Paths have no default: they come only from the user. */
export const LabServantSettings = Schema.Struct({
  enabled: flag(false),
  sourcePath: text,
  environmentsRoot: text,
  defaultClient: text,
  cloneProfile: LabServantCloneProfile.pipe(
    Schema.withDecodingDefault(Effect.succeed("development" as const)),
  ),
  phpVersion: text,
  adminUser: text,
  startAfterCreate: flag(false),
  notifyOnJobEnd: flag(true),
  browser: LabServantBrowser.pipe(Schema.withDecodingDefault(Effect.succeed("default" as const))),
});
export type LabServantSettings = typeof LabServantSettings.Type;

export const LabServantSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  sourcePath: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1024))),
  environmentsRoot: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1024))),
  defaultClient: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1024))),
  cloneProfile: Schema.optionalKey(LabServantCloneProfile),
  phpVersion: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1024))),
  adminUser: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1024))),
  startAfterCreate: Schema.optionalKey(Schema.Boolean),
  notifyOnJobEnd: Schema.optionalKey(Schema.Boolean),
  browser: Schema.optionalKey(LabServantBrowser),
});
export type LabServantSettingsPatch = typeof LabServantSettingsPatch.Type;

/** Turning LabServant on or pointing it at other folders decides where host commands run. */
export const labServantPatchRunsCommands = (patch: LabServantSettingsPatch | undefined) =>
  patch !== undefined &&
  (patch.enabled !== undefined ||
    patch.sourcePath !== undefined ||
    patch.environmentsRoot !== undefined);

// ── Wire records ─────────────────────────────────────────────────────────────

/** An environment record id, or `"source"` for the source checkout. */
export const LabServantTarget = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
export type LabServantTarget = typeof LabServantTarget.Type;
export const LABSERVANT_SOURCE_TARGET = "source";

export const LabServantEnvironmentStatus = Schema.Literals([
  "creating",
  "ready",
  "failed",
  "removing",
]);
export type LabServantEnvironmentStatus = typeof LabServantEnvironmentStatus.Type;

export const LabServantGitSummary = Schema.Struct({
  branch: Schema.NullOr(Schema.String),
  head: Schema.String,
  changedFiles: NonNegativeInt,
  ahead: Schema.NullOr(NonNegativeInt),
  behind: Schema.NullOr(NonNegativeInt),
  upstream: Schema.optionalKey(Schema.Struct({ ahead: NonNegativeInt, behind: NonNegativeInt })),
  error: Schema.optionalKey(Schema.String),
});
export type LabServantGitSummary = typeof LabServantGitSummary.Type;

export const LabServantHealthSummary = Schema.Struct({
  checkedAt: IsoDateTime,
  pendingMigrations: NonNegativeInt,
  unknownMigrations: NonNegativeInt,
  /** At most 20 names from a health check; snapshots carry the first 5. */
  unknownNames: Schema.Array(Schema.String),
  errorsLastHour: NonNegativeInt,
  vite: Schema.NullOr(Schema.String),
  envMissing: NonNegativeInt,
  anonymized: Schema.NullOr(Schema.Boolean),
  telescope: Schema.Boolean,
  debugbar: Schema.Boolean,
  databaseBytes: Schema.Number,
  testDatabaseBytes: Schema.Number,
  problems: Schema.Array(Schema.String),
});
export type LabServantHealthSummary = typeof LabServantHealthSummary.Type;

export const LabServantDevStatus = Schema.Literals([
  "starting",
  "running",
  "stopping",
  "stopped",
  "failed",
  "restarting",
]);
export type LabServantDevStatus = typeof LabServantDevStatus.Type;

export const LabServantDevSummary = Schema.Struct({
  status: LabServantDevStatus,
  externalProcesses: NonNegativeInt,
});
export type LabServantDevSummary = typeof LabServantDevSummary.Type;

export const LabServantRecovery = Schema.Struct({
  action: Schema.Literals(["resume", "remove", "inspect"]),
  reason: Schema.String,
});
export type LabServantRecovery = typeof LabServantRecovery.Type;

/** An environment as clients see it: no command output, no step lists. */
export const LabServantEnvironment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  client: Schema.String,
  status: LabServantEnvironmentStatus,
  createdAt: IsoDateTime,
  linked: Schema.Boolean,
  siteUrl: Schema.NullOr(Schema.String),
  database: Schema.String,
  testDatabase: Schema.String,
  otherOwnedDatabases: Schema.Array(Schema.String),
  cloneProfile: LabServantCloneProfile,
  pinned: Schema.Boolean,
  notes: Schema.String,
  setupBranch: Schema.optionalKey(Schema.String),
  pendingReturn: Schema.optionalKey(
    Schema.Struct({ commit: Schema.String, rebuildTests: Schema.Boolean }),
  ),
  recovery: Schema.optionalKey(LabServantRecovery),
  git: Schema.optionalKey(LabServantGitSummary),
  health: Schema.optionalKey(LabServantHealthSummary),
  dev: Schema.optionalKey(LabServantDevSummary),
  activeJobId: Schema.optionalKey(Schema.String),
});
export type LabServantEnvironment = typeof LabServantEnvironment.Type;

export const LabServantJobStatus = Schema.Literals([
  "queued",
  "running",
  "done",
  "failed",
  "cancelled",
]);
export type LabServantJobStatus = typeof LabServantJobStatus.Type;

export const LabServantStepStatus = Schema.Literals(["running", "done", "failed", "skipped"]);
export type LabServantStepStatus = typeof LabServantStepStatus.Type;

/** At most this many characters of a job's error go out with a summary; `read job` has it all. */
export const LABSERVANT_SUMMARY_ERROR_LIMIT = 300;
/** Unknown migration names a snapshot carries per checkout; a health check returns more. */
export const LABSERVANT_SNAPSHOT_MIGRATION_NAMES = 5;

export const LabServantJobSummary = Schema.Struct({
  id: Schema.String,
  target: LabServantTarget,
  kind: Schema.String,
  title: Schema.String,
  status: LabServantJobStatus,
  createdAt: IsoDateTime,
  startedAt: Schema.optionalKey(IsoDateTime),
  finishedAt: Schema.optionalKey(IsoDateTime),
  summary: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  currentStep: Schema.optionalKey(
    Schema.Struct({
      index: NonNegativeInt,
      message: Schema.String,
      detail: Schema.optionalKey(Schema.String),
    }),
  ),
  stepCount: NonNegativeInt,
  cancellable: Schema.Boolean,
  interruptible: Schema.Boolean,
});
export type LabServantJobSummary = typeof LabServantJobSummary.Type;

export const LabServantJobStep = Schema.Struct({
  message: Schema.String,
  status: LabServantStepStatus,
  time: IsoDateTime,
  finishedAt: Schema.optionalKey(IsoDateTime),
  outputSize: NonNegativeInt,
  /** The last 64 KB, only when asked for. */
  output: Schema.optionalKey(Schema.String),
});
export type LabServantJobStep = typeof LabServantJobStep.Type;

export const LabServantJobDetail = Schema.Struct({
  ...LabServantJobSummary.fields,
  steps: Schema.Array(LabServantJobStep),
});
export type LabServantJobDetail = typeof LabServantJobDetail.Type;

export const LabServantCapabilities = Schema.Struct({
  platform: Schema.String,
  herd: Schema.Boolean,
  tablePlus: Schema.Boolean,
  finder: Schema.Boolean,
  mysqlClient: Schema.Boolean,
  clone: Schema.Literals(["clonefile", "reflink", "copy"]),
});
export type LabServantCapabilities = typeof LabServantCapabilities.Type;

export const LabServantConfigured = Schema.Struct({
  ok: Schema.Boolean,
  problem: Schema.optionalKey(Schema.String),
});
export type LabServantConfigured = typeof LabServantConfigured.Type;

export const LabServantSourceState = Schema.Struct({
  path: Schema.String,
  ready: Schema.Boolean,
  siteUrl: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  git: Schema.optionalKey(LabServantGitSummary),
  health: Schema.optionalKey(LabServantHealthSummary),
});
export type LabServantSourceState = typeof LabServantSourceState.Type;

export const LabServantTask = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.String,
  group: Schema.Literals(["tests", "quality", "app", "data"]),
});
export type LabServantTask = typeof LabServantTask.Type;

export const LabServantDisabledSnapshot = Schema.Struct({ enabled: Schema.Literal(false) });

export const LabServantEnabledSnapshot = Schema.Struct({
  enabled: Schema.Literal(true),
  configured: LabServantConfigured,
  capabilities: LabServantCapabilities,
  importNeeded: Schema.Boolean,
  source: LabServantSourceState,
  environments: Schema.Array(LabServantEnvironment),
  /** Active jobs plus the newest finished ones. */
  jobs: Schema.Array(LabServantJobSummary),
  tasks: Schema.Array(LabServantTask),
});
export type LabServantEnabledSnapshot = typeof LabServantEnabledSnapshot.Type;

export const LabServantSnapshot = Schema.Union([
  LabServantDisabledSnapshot,
  LabServantEnabledSnapshot,
]);
export type LabServantSnapshot = typeof LabServantSnapshot.Type;

export const LabServantUpdate = Schema.Union([
  Schema.TaggedStruct("snapshot", { snapshot: LabServantSnapshot }),
  Schema.TaggedStruct("changes", {
    environments: Schema.optionalKey(Schema.Array(LabServantEnvironment)),
    removedEnvironmentIds: Schema.optionalKey(Schema.Array(Schema.String)),
    jobs: Schema.optionalKey(Schema.Array(LabServantJobSummary)),
    /** Jobs that left the window: pruned, or pushed out by newer jobs. */
    removedJobIds: Schema.optionalKey(Schema.Array(Schema.String)),
    source: Schema.optionalKey(LabServantSourceState),
    capabilities: Schema.optionalKey(LabServantCapabilities),
    configured: Schema.optionalKey(LabServantConfigured),
    importNeeded: Schema.optionalKey(Schema.Boolean),
  }),
  // Not replayed to new subscribers; drives notifications.
  Schema.TaggedStruct("jobFinished", { job: LabServantJobSummary }),
]);
export type LabServantUpdate = typeof LabServantUpdate.Type;

export const LabServantOutputTarget = Schema.Union([
  Schema.TaggedStruct("job", { jobId: Schema.String, step: NonNegativeInt }),
  Schema.TaggedStruct("dev", { environmentId: Schema.String }),
]);
export type LabServantOutputTarget = typeof LabServantOutputTarget.Type;

export const LabServantOutputEvent = Schema.Union([
  Schema.TaggedStruct("replay", { text: Schema.String }),
  Schema.TaggedStruct("append", { text: Schema.String }),
]);
export type LabServantOutputEvent = typeof LabServantOutputEvent.Type;

// ── Actions ──────────────────────────────────────────────────────────────────

const environmentId = Schema.String;
const confirm = Schema.String.check(Schema.isMaxLength(128));

export const LabServantRoutine = Schema.Literals(["migrate", "clear-config", "dump-autoload"]);
export type LabServantRoutine = typeof LabServantRoutine.Type;

export const LabServantGitOp = Schema.Literals([
  "fetch",
  "pull",
  "merge-master",
  "switch",
  "checkout",
  "master",
]);
export type LabServantGitOp = typeof LabServantGitOp.Type;

export const LabServantToggleName = Schema.Literals(["telescope", "debugbar"]);
export type LabServantToggleName = typeof LabServantToggleName.Type;

export const LabServantHostApp = Schema.Literals(["finder", "tableplus"]);
export type LabServantHostApp = typeof LabServantHostApp.Type;

export const LabServantAction = Schema.Union([
  Schema.TaggedStruct("environment.create", {
    name: Schema.String.check(Schema.isMaxLength(64)),
    client: Schema.String.check(Schema.isMaxLength(128)),
    branch: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    profile: Schema.optionalKey(LabServantCloneProfile),
    start: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("environment.resume", { environmentId }),
  Schema.TaggedStruct("environment.remove", { environmentId, confirm }),
  Schema.TaggedStruct("environment.resetTests", { environmentId, confirm }),
  Schema.TaggedStruct("environment.switchClient", {
    environmentId,
    client: Schema.String.check(Schema.isMaxLength(128)),
    profile: Schema.optionalKey(LabServantCloneProfile),
    confirm,
  }),
  Schema.TaggedStruct("environment.stableDatabase", { environmentId }),
  Schema.TaggedStruct("environment.routine", {
    target: LabServantTarget,
    routine: LabServantRoutine,
  }),
  Schema.TaggedStruct("environment.setMeta", {
    environmentId,
    pinned: Schema.optionalKey(Schema.Boolean),
    notes: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
  }),
  Schema.TaggedStruct("environment.syncEnv", { target: LabServantTarget }),
  Schema.TaggedStruct("environment.setToggle", {
    target: LabServantTarget,
    name: LabServantToggleName,
    enabled: Schema.Boolean,
  }),
  Schema.TaggedStruct("git", {
    environmentId,
    op: LabServantGitOp,
    branch: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    ref: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    create: Schema.optionalKey(Schema.Boolean),
    migrate: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("test", {
    target: LabServantTarget,
    filter: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
    path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  }),
  Schema.TaggedStruct("testCommit", {
    environmentId,
    commit: Schema.String.check(Schema.isMaxLength(64)),
    files: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(500)))),
    filter: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  }),
  Schema.TaggedStruct("task", {
    target: LabServantTarget,
    taskId: Schema.String.check(Schema.isMaxLength(64)),
  }),
  Schema.TaggedStruct("artisan", {
    target: LabServantTarget,
    /** A command line, split without a shell. */
    args: Schema.String.check(Schema.isMaxLength(500)),
    confirm: Schema.optionalKey(confirm),
  }),
  Schema.TaggedStruct("composer", {
    target: LabServantTarget,
    /** A project script and its arguments, split without a shell. */
    script: Schema.String.check(Schema.isMaxLength(500)),
    confirm: Schema.optionalKey(confirm),
  }),
  Schema.TaggedStruct("dev", {
    environmentId,
    op: Schema.Literals(["start", "stop", "restart"]),
  }),
  Schema.TaggedStruct("dev.stopExternal", { environmentId, pid: NonNegativeInt }),
  Schema.TaggedStruct("logs.clear", {
    target: LabServantTarget,
    file: Schema.String.check(Schema.isMaxLength(500)),
  }),
  Schema.TaggedStruct("loginLink", { environmentId: LabServantTarget }),
  Schema.TaggedStruct("openOnHost", { target: LabServantTarget, app: LabServantHostApp }),
  /** Opens a checkout's site, or a signed login page, in the preferred browser on the host. */
  Schema.TaggedStruct("openInBrowser", { environmentId: LabServantTarget, login: Schema.Boolean }),
  Schema.TaggedStruct("source.update", {}),
  Schema.TaggedStruct("health.refresh", { environmentId: Schema.optionalKey(environmentId) }),
  Schema.TaggedStruct("job.stop", { jobId: Schema.String }),
  Schema.TaggedStruct("import", {
    stateFile: Schema.String.check(Schema.isMaxLength(1024)),
    dryRun: Schema.Boolean,
  }),
]);
export type LabServantAction = typeof LabServantAction.Type;
export type LabServantActionTag = LabServantAction["_tag"];

export const LabServantImportReport = Schema.Struct({
  stateFile: Schema.String,
  version: NonNegativeInt,
  dryRun: Schema.Boolean,
  imported: Schema.Boolean,
  environments: NonNegativeInt,
  jobs: NonNegativeInt,
  /** Environments whose recorded path is not `<root>/<name>`. */
  mismatches: Schema.Array(
    Schema.Struct({ name: Schema.String, path: Schema.String, expected: Schema.String }),
  ),
  /** Environments imported as failed because their marker is missing or wrong. */
  failedMarkers: Schema.Array(Schema.String),
  /** Setting names copied into Labs. */
  settings: Schema.Array(Schema.String),
});
export type LabServantImportReport = typeof LabServantImportReport.Type;

export const LabServantActionResult = Schema.Union([
  Schema.TaggedStruct("job", { job: LabServantJobSummary }),
  Schema.TaggedStruct("url", { url: Schema.String }),
  Schema.TaggedStruct("health", { health: LabServantHealthSummary }),
  Schema.TaggedStruct("import", { report: LabServantImportReport }),
  Schema.TaggedStruct("done", {}),
]);
export type LabServantActionResult = typeof LabServantActionResult.Type;

// ── Queries ──────────────────────────────────────────────────────────────────

/** Where the last log read ended; a smaller size or another identity means the file rotated. */
export const LabServantLogCursor = Schema.Struct({
  file: Schema.String,
  offset: NonNegativeInt,
  size: NonNegativeInt,
  /** Opaque id of the file read; a replaced file has another one. */
  identity: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type LabServantLogCursor = typeof LabServantLogCursor.Type;

export const LabServantQuery = Schema.Union([
  Schema.TaggedStruct("job", { jobId: Schema.String, output: Schema.optionalKey(Schema.Boolean) }),
  Schema.TaggedStruct("gitDetails", { target: LabServantTarget }),
  Schema.TaggedStruct("branches", {
    search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    refresh: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("clients", {}),
  Schema.TaggedStruct("logs.list", { target: LabServantTarget }),
  Schema.TaggedStruct("logs.read", {
    target: LabServantTarget,
    file: Schema.String.check(Schema.isMaxLength(500)),
    before: Schema.optionalKey(NonNegativeInt),
    after: Schema.optionalKey(LabServantLogCursor),
    errorsOnly: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("envDrift", { target: LabServantTarget }),
  Schema.TaggedStruct("toggles", { target: LabServantTarget }),
  Schema.TaggedStruct("composerScripts", { target: LabServantTarget }),
  Schema.TaggedStruct("herd", { environmentId: LabServantTarget }),
  Schema.TaggedStruct("importCandidates", {
    paths: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(1024)))),
  }),
  Schema.TaggedStruct("suggestName", {}),
]);
export type LabServantQuery = typeof LabServantQuery.Type;
export type LabServantQueryTag = LabServantQuery["_tag"];

export const LabServantCommit = Schema.Struct({
  hash: Schema.String,
  subject: Schema.String,
  author: Schema.String,
  date: IsoDateTime,
});
export type LabServantCommit = typeof LabServantCommit.Type;

export const LabServantFileChange = Schema.Struct({ status: Schema.String, path: Schema.String });
export type LabServantFileChange = typeof LabServantFileChange.Type;

export const LabServantBranch = Schema.Struct({
  name: Schema.String,
  date: IsoDateTime,
  subject: Schema.String,
  author: Schema.String,
});
export type LabServantBranch = typeof LabServantBranch.Type;

export const LabServantClient = Schema.Struct({
  name: Schema.String,
  database: Schema.String,
  available: Schema.Boolean,
  bytes: Schema.Number,
  telemetryBytes: Schema.Number,
});
export type LabServantClient = typeof LabServantClient.Type;

export const LabServantLogFile = Schema.Struct({
  path: Schema.String,
  size: NonNegativeInt,
  modifiedAt: IsoDateTime,
  kind: Schema.Literals(["laravel", "legacy", "other"]),
});
export type LabServantLogFile = typeof LabServantLogFile.Type;

export const LabServantLogEntry = Schema.Struct({
  time: Schema.String,
  level: Schema.String,
  channel: Schema.String,
  message: Schema.String,
  details: Schema.String,
  offset: NonNegativeInt,
});
export type LabServantLogEntry = typeof LabServantLogEntry.Type;

export const LabServantHerdDiagnostics = Schema.Struct({
  available: Schema.Boolean,
  linked: Schema.Boolean,
  secured: Schema.Boolean,
  isolatedPhp: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  /** Herd itself, across the whole Mac; absent when `herd status` can't be read. */
  runtime: Schema.optionalKey(
    Schema.Struct({
      version: Schema.String,
      fpm: Schema.Literals(["healthy", "repairing", "unhealthy", "unknown"]),
      services: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String })),
    }),
  ),
  /** What Herd knows about this site; absent when `herd site:info` can't be read. */
  site: Schema.optionalKey(Schema.Struct({ node: Schema.String, artisanDev: Schema.Boolean })),
  problems: Schema.Array(Schema.String),
});
export type LabServantHerdDiagnostics = typeof LabServantHerdDiagnostics.Type;

export const LabServantImportCandidate = Schema.Struct({
  path: Schema.String,
  version: NonNegativeInt,
  modifiedAt: IsoDateTime,
  environments: NonNegativeInt,
  inferredRoot: Schema.NullOr(Schema.String),
  inferredSource: Schema.NullOr(Schema.String),
  lockHeld: Schema.Boolean,
});
export type LabServantImportCandidate = typeof LabServantImportCandidate.Type;

export const LabServantQueryResult = Schema.Union([
  Schema.TaggedStruct("job", { job: LabServantJobDetail }),
  Schema.TaggedStruct("gitDetails", {
    /** At most 20. */
    commits: Schema.Array(LabServantCommit),
    changes: Schema.Array(LabServantFileChange),
  }),
  Schema.TaggedStruct("branches", {
    /** At most 50. */
    branches: Schema.Array(LabServantBranch),
    fetchedAt: Schema.NullOr(IsoDateTime),
  }),
  Schema.TaggedStruct("clients", {
    clients: Schema.Array(LabServantClient),
    freeBytes: Schema.NullOr(Schema.Number),
  }),
  Schema.TaggedStruct("logs.list", { files: Schema.Array(LabServantLogFile) }),
  Schema.TaggedStruct("logs.read", {
    file: Schema.String,
    size: NonNegativeInt,
    from: NonNegativeInt,
    /** At most 200 entries and 256 KB. */
    entries: Schema.Array(LabServantLogEntry),
    truncated: Schema.Boolean,
    /** Pass as `after` to read what is appended next. */
    cursor: LabServantLogCursor,
    /** The file shrank or was replaced since `after`; reading restarted from the tail. */
    rotated: Schema.Boolean,
  }),
  Schema.TaggedStruct("envDrift", { missing: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("toggles", {
    telescope: Schema.Boolean,
    debugbar: Schema.Boolean,
  }),
  Schema.TaggedStruct("composerScripts", { scripts: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("herd", { diagnostics: LabServantHerdDiagnostics }),
  Schema.TaggedStruct("importCandidates", {
    candidates: Schema.Array(LabServantImportCandidate),
    /** The newest version 4 file, the import default. */
    defaultPath: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("suggestName", { name: Schema.String }),
]);
export type LabServantQueryResult = typeof LabServantQueryResult.Type;

// ── Errors ───────────────────────────────────────────────────────────────────

export const LabServantRefusalReason = Schema.Literals([
  "disabled",
  "not-configured",
  "not-implemented",
  "invalid-input",
  "invalid-name",
  "invalid-branch",
  "invalid-command",
  "busy",
  "paths-changing",
  "not-found",
  "not-ready",
  "cannot-stop",
  "dirty-checkout",
  "pending-return",
  "confirm-mismatch",
  "redirected-path",
  "marker-mismatch",
  "database-config-changed",
  "unavailable-on-machine",
  "already-imported",
  "ls-manager-running",
  "owned-elsewhere",
  "approval-declined",
  "approval-unavailable",
  "source-not-ready",
  "state-unreadable",
  "state-not-saved",
  "state-too-new",
  "held-test-slot",
  "test-filter-required",
  "test-file-missing",
  "separate-test-database",
  "unknown-artisan-command",
  "project-scripts-only",
  "source-not-master",
  "source-ahead",
  "frontend-build-missing",
  "source-db-not-local",
  "dev-running",
  "dev-running-elsewhere",
  "outside-project",
  "client-unavailable",
  "not-enough-space",
  "name-taken",
  "rename-unfinished",
  "already-current",
  "database-not-movable",
]);
export type LabServantRefusalReason = typeof LabServantRefusalReason.Type;

const LABSERVANT_REFUSAL_MESSAGES: Record<LabServantRefusalReason, string> = {
  disabled: "LabServant is turned off. Turn it on in Settings → Labs.",
  "not-configured": "LabServant isn't set up yet. Check the folders in Settings → Labs.",
  "not-implemented": "This LabServant action isn't available in this build yet.",
  "invalid-input": "That request isn't valid.",
  "invalid-name":
    "Use a city name such as haarlem or labservant.haarlem: lowercase letters, numbers and hyphens, starting with a letter.",
  "invalid-branch": "Choose a valid Git branch name.",
  "invalid-command": "That command line isn't complete. Check for an unclosed quote.",
  busy: "This environment already has a job in progress. Wait for it to finish.",
  "paths-changing":
    "LabServant is switching folders after the running jobs finish. Try again then.",
  "not-found": "LabServant couldn't find that environment or job.",
  "not-ready": "Finish this environment's setup first.",
  "cannot-stop": "This job can't be stopped.",
  "dirty-checkout": "The checkout has uncommitted changes. Commit or discard them first.",
  "pending-return":
    "A return to master in this environment didn't finish. Finish it with Back to master first.",
  "confirm-mismatch": "Type the environment's full name to confirm.",
  "redirected-path": "Refusing to work in a checkout path that was moved or redirected.",
  "marker-mismatch": "The environment's ownership marker is missing or doesn't match its record.",
  "database-config-changed":
    "The checkout's database settings were changed outside LabServant; refusing this action.",
  "unavailable-on-machine": "That isn't available on this machine.",
  "already-imported": "LabServant state was already imported or has environments of its own.",
  "ls-manager-running": "LS Manager is still running. Quit it before using LabServant here.",
  "owned-elsewhere": "Another T3 Code server is managing LabServant on this machine.",
  "approval-declined": "The user declined this action.",
  "approval-unavailable":
    "This action needs the user's approval. Ask the user to run it from the LabServant panel.",
  "source-not-ready":
    "The source checkout didn't finish updating. Run Update source before creating environments.",
  "state-unreadable": "LabServant's state file can't be read. Restore it before continuing.",
  "state-not-saved": "LabServant couldn't save its state. Check the disk, then try again.",
  "state-too-new": "This state file was written by a newer version and can't be read here.",
  "held-test-slot":
    "Still holds a test slot from an older LS Manager. Release it with that version first; nothing was changed.",
  "test-filter-required": "Provide a test name filter or a test file inside tests/.",
  "test-file-missing":
    "That test file doesn't exist in this checkout. Switch to the branch that has this test, or check the path.",
  "separate-test-database": "Tests need a separate test database in .env.testing.",
  "unknown-artisan-command": "Unknown artisan command. Use the full command name.",
  "project-scripts-only": "Composer runs this project's own scripts only.",
  "source-not-master": "The source checkout must stay on master. Switch it back first.",
  "source-ahead":
    "The source's master has local commits. Resolve them first; nothing was reset or rebased.",
  "frontend-build-missing":
    "The source checkout is missing its committed frontend build (public/build/manifest.json).",
  "source-db-not-local": "Migrations need a local MySQL database in the source .env.",
  "dev-running": "Stop the dev stack and any processes started from a terminal first.",
  "dev-running-elsewhere":
    "A dev stack for this checkout is already running from a terminal. Stop it there or from Health first.",
  "outside-project":
    "This thread's project isn't that LabServant checkout. Use the LabServant panel or a thread in that checkout.",
  "client-unavailable": "Choose a client with an existing local database.",
  "not-enough-space": "Not enough free disk space for the database copy and checkout.",
  "name-taken":
    "That name is already used by an environment, a folder or a Herd site. Choose another name.",
  "rename-unfinished":
    "A database rename didn't finish. Finish it with t3 labservant env <name> stable-database first.",
  "already-current": "Nothing to change: the environment already uses that.",
  "database-not-movable": "The database can't be moved safely. Inspect it before retrying.",
};

/**
 * A request LabServant refuses on purpose. The message is fixed per reason unless
 * `detail` carries LS Manager's specific wording, which then replaces it whole.
 */
export class LabServantRefusal extends Schema.TaggedError<LabServantRefusal>()(
  "LabServantRefusal",
  {
    reason: LabServantRefusalReason,
    environmentName: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    if (this.detail !== undefined) return this.detail;
    const base = LABSERVANT_REFUSAL_MESSAGES[this.reason];
    return this.environmentName === undefined ? base : `${this.environmentName}: ${base}`;
  }
}
export const isLabServantRefusal = Schema.is(LabServantRefusal);

/**
 * A host command failed. `output` is the redacted tail (≤3000 characters) the job
 * step shows; like DeviceBootError's diagnostics it serves authorized users and agents
 * diagnosing their own checkout, and it never goes into the message.
 */
export class LabServantCommandError extends Schema.TaggedError<LabServantCommandError>()(
  "LabServantCommandError",
  {
    /** The program, or `artisan <command>`; never its arguments. */
    command: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
    output: Schema.String,
  },
) {
  override get message(): string {
    return `${this.command} failed (${this.signal ?? this.exitCode ?? "did not start"})`;
  }
}
export const isLabServantCommandError = Schema.is(LabServantCommandError);

export const LabServantError = Schema.Union([LabServantRefusal, LabServantCommandError]);
export type LabServantError = typeof LabServantError.Type;

// ── RPCs ─────────────────────────────────────────────────────────────────────

export const LABSERVANT_WS_METHODS = {
  subscribe: "labservant.subscribe",
  subscribeOutput: "labservant.subscribeOutput",
  read: "labservant.read",
  act: "labservant.act",
} as const;

const LabServantRpcError = Schema.Union([
  LabServantRefusal,
  LabServantCommandError,
  EnvironmentAuthorizationError,
]);

export const LabServantRpcs = [
  Rpc.make(LABSERVANT_WS_METHODS.subscribe, {
    payload: Schema.Struct({}),
    success: LabServantUpdate,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  Rpc.make(LABSERVANT_WS_METHODS.subscribeOutput, {
    payload: LabServantOutputTarget,
    success: LabServantOutputEvent,
    error: LabServantRpcError,
    stream: true,
  }),
  Rpc.make(LABSERVANT_WS_METHODS.read, {
    payload: LabServantQuery,
    success: LabServantQueryResult,
    error: LabServantRpcError,
  }),
  Rpc.make(LABSERVANT_WS_METHODS.act, {
    payload: LabServantAction,
    success: LabServantActionResult,
    error: LabServantRpcError,
  }),
] as const;

/** Base scope per method; `labServantRequiredScopes` adds what a payload needs. */
export const LABSERVANT_RPC_SCOPES = {
  [LABSERVANT_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
  // Command output can carry anything a command prints, as a terminal does.
  [LABSERVANT_WS_METHODS.subscribeOutput]: AuthTerminalReadScope,
  // Logs, Git and .env drift read files in the checkouts.
  [LABSERVANT_WS_METHODS.read]: AuthFilesystemReadScope,
  // Every action runs host commands, as a terminal does.
  [LABSERVANT_WS_METHODS.act]: AuthTerminalOperateScope,
} as const satisfies Record<
  (typeof LABSERVANT_WS_METHODS)[keyof typeof LABSERVANT_WS_METHODS],
  AuthEnvironmentScope
>;

export const LABSERVANT_RPC_AGGREGATES = {
  [LABSERVANT_WS_METHODS.subscribe]: "labservant",
  [LABSERVANT_WS_METHODS.subscribeOutput]: "labservant",
  [LABSERVANT_WS_METHODS.read]: "labservant",
  [LABSERVANT_WS_METHODS.act]: "labservant",
} as const;

const tagOf = (input: unknown) =>
  Predicate.hasProperty(input, "_tag") && typeof input._tag === "string" ? input._tag : undefined;

/** Scopes a LabServant payload needs beyond its method's base scope; undefined for other methods. */
export function labServantRequiredScopes(
  method: string,
  input: unknown,
): ReadonlyArray<AuthEnvironmentScope> | undefined {
  if (method === LABSERVANT_WS_METHODS.read) {
    return tagOf(input) === "job" && Predicate.hasProperty(input, "output") && input.output === true
      ? [AuthFilesystemReadScope, AuthTerminalReadScope]
      : [AuthFilesystemReadScope];
  }
  if (method === LABSERVANT_WS_METHODS.act) {
    // Import writes Labs settings and adopts checkouts that LabServant then runs commands in.
    return tagOf(input) === "import"
      ? [AuthSettingsWriteScope, AuthTerminalOperateScope]
      : [AuthTerminalOperateScope];
  }
  return undefined;
}
