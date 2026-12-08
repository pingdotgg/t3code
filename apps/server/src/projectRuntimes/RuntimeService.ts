import {
  RuntimeCommandError,
  RuntimeMissingError,
  RuntimeNotConfiguredError,
  RuntimePathCheckError,
  RuntimeStartNotApprovedError,
  RuntimeUnavailableError,
  type ProjectId,
  type ProjectRuntimeCheckInput,
  type ProjectRuntimeCheckResult,
  type ProjectRuntimeCommand,
  type ProjectRuntimeConfig,
  type ProjectRuntimeDetectResult,
  type ProjectRuntimeId,
  type RuntimeError,
  type RuntimePathCheckSummary,
  type RuntimeProjectState,
  type RuntimeRunState,
  type ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  expandProjectRuntimeArgs,
  projectRuntimePlaceholderValues,
  toRuntimePath,
  projectRuntimeById,
} from "@t3tools/shared/projectRuntimes";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ServerConfig from "../config.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProcessRunner, type ProcessRunError } from "../processRunner.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { ProjectRuntimeResolver, type ProjectRuntimeResolution } from "./ProjectRuntimeResolver.ts";
import { isRuntimeFailureExit, runtimeDiagnostics, runtimeKey } from "./runtimeExec.ts";
import { RuntimeStartApprovals } from "./RuntimeStartApprovals.ts";
import {
  formatWorkdirWarning,
  runRuntimePathCheck,
  runtimeHostLabel,
  type RuntimePathCheckResult,
  type RuntimePathLabel,
} from "./runtimePathCheck.ts";

const REFRESH_INTERVAL = "60 seconds";
const REFRESH_CONCURRENCY = 4;
const STATUS_TIMEOUT_SECONDS = 30;
const START_TIMEOUT_SECONDS = 600;
const STOP_TIMEOUT_SECONDS = 120;
const MAX_MESSAGE_CHARS = 2_000;
// Long enough that a checkpoint's burst of git calls shares one status check.
const READY_TTL_MS = 5_000;

type ProviderHomeLabel = "claudeHome" | "codexHome";

export type RuntimeProgressEvent =
  | { readonly _tag: "starting" }
  | { readonly _tag: "checkingPaths" };

export interface RuntimeReady {
  readonly runtimeId: ProjectRuntimeId;
  readonly runtime: ProjectRuntimeConfig;
  readonly source: "auto" | "chosen";
  readonly projectRoot: string;
  readonly runtimeProjectRoot: string;
  readonly pathCheck: RuntimePathCheckResult;
}

export class RuntimeService extends Context.Service<
  RuntimeService,
  {
    /** Null means a host project: nothing runs. */
    readonly ensureReady: (input: {
      readonly projectId: ProjectId;
      readonly extraPaths?: ReadonlyArray<{
        readonly label: ProviderHomeLabel;
        readonly hostPath: string;
      }>;
      /** A provider home left at its default: checked too, but only ever reported. */
      readonly defaultHome?: ProviderHomeLabel;
      readonly onProgress?: (event: RuntimeProgressEvent) => Effect.Effect<void>;
    }) => Effect.Effect<RuntimeReady | null, RuntimeError>;
    readonly start: (projectId: ProjectId) => Effect.Effect<RuntimeProjectState, RuntimeError>;
    readonly stop: (projectId: ProjectId) => Effect.Effect<RuntimeProjectState, RuntimeError>;
    readonly check: (projectId: ProjectId) => Effect.Effect<RuntimeProjectState, RuntimeError>;
    /** The last state seen for this runtime and project root; resolves nothing, runs no command. */
    readonly runState: (
      runtimeId: string,
      projectRoot: string,
    ) => Effect.Effect<RuntimeRunState | undefined>;
    /** Reads cached state and runs no command. */
    readonly getProjectRuntime: (projectId: ProjectId) => Effect.Effect<{
      readonly resolution: ProjectRuntimeResolution;
      readonly state: RuntimeProjectState | undefined;
    } | null>;
    /** Call after an exec exits so a runtime failure is never reported as a command failure. */
    readonly reportExecExit: (input: {
      readonly projectId: ProjectId;
      readonly code: number | null;
      readonly stderr: string;
    }) => Effect.Effect<void, RuntimeUnavailableError>;
    /** Call when a worktree of the project is added or removed, so its folders are checked again. */
    readonly reportWorktreeChange: (projectId: ProjectId) => Effect.Effect<void>;
    /**
     * Tests a saved runtime for a project without starting it and without touching the pushed
     * state, so it may differ from the runtime the project resolves to.
     */
    readonly checkRuntime: (
      input: ProjectRuntimeCheckInput,
    ) => Effect.Effect<ProjectRuntimeCheckResult>;
    /** What Auto would pick for the project. */
    readonly detectRuntime: (projectId: ProjectId) => Effect.Effect<ProjectRuntimeDetectResult>;
    readonly refresh: Effect.Effect<void>;
    /** Changes only; refreshes while someone listens. */
    readonly streamStates: Stream.Stream<ReadonlyArray<RuntimeProjectState>>;
  }
>()("t3/projectRuntimes/RuntimeService") {}

interface Target {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly projectRoot: string;
  readonly runtimeId: ProjectRuntimeId;
  readonly runtime: ProjectRuntimeConfig;
  readonly source: "auto" | "chosen";
  readonly key: string;
}

interface KeyState {
  readonly state: RuntimeRunState;
  readonly since: string;
  readonly message?: string;
  readonly pathCheck?: RuntimePathCheckSummary;
}

interface ProjectEntry {
  readonly key: string;
  readonly runtimeId: string;
  readonly source: "auto" | "chosen";
}

interface ReadySession {
  readonly runtime: ProjectRuntimeConfig;
  readonly readyUntil: number;
  readonly pathChecks: ReadonlyMap<string, RuntimePathCheckResult>;
}

interface Snapshot {
  readonly keys: ReadonlyMap<string, KeyState>;
  readonly projects: ReadonlyMap<ProjectId, ProjectEntry>;
}

const truncate = (text: string) => text.slice(0, MAX_MESSAGE_CHARS);
const tail = (text: string) => text.slice(-MAX_MESSAGE_CHARS);

const describeRunError = (error: ProcessRunError) =>
  error._tag === "ProcessSpawnError"
    ? `${error.message}: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`
    : error.message;

const isRunning = (runtime: ProjectRuntimeConfig, stdout: string) =>
  new RegExp(runtime.status.runningPattern).test(stdout);

const wireStateOf = (
  entry: Pick<Target, "projectId" | "source"> & { readonly runtimeId: string },
  key: KeyState,
): RuntimeProjectState => ({
  projectId: entry.projectId,
  runtimeId: entry.runtimeId,
  state: key.state,
  source: entry.source,
  since: key.since,
  ...(key.message === undefined ? {} : { message: key.message }),
  ...(key.pathCheck === undefined ? {} : { pathCheck: key.pathCheck }),
});

const toWireStates = (snapshot: Snapshot): ReadonlyArray<RuntimeProjectState> =>
  [...snapshot.projects]
    .flatMap(([projectId, entry]) => {
      const key = snapshot.keys.get(entry.key);
      return key === undefined ? [] : [wireStateOf({ projectId, ...entry }, key)];
    })
    .sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));

/** The settings a project's resolution reads, so other settings writes skip the refresh. */
const resolutionSettingsOf = (settings: ServerSettings) =>
  JSON.stringify([
    settings.runtimes,
    settings.runIn,
    Object.entries(settings.projectSettingsOverrides).map(([projectId, overrides]) => [
      projectId,
      overrides.runIn,
    ]),
  ]);

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner;
  const projects = yield* ProjectStoreV2;
  const resolver = yield* ProjectRuntimeResolver;
  const settingsService = yield* ServerSettingsService;
  const startApprovals = yield* RuntimeStartApprovals;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<
    ProcessRunner | Path.Path | FileSystem.FileSystem | SecureRandom.SecureRandom
  >();

  const snapshotRef = yield* SubscriptionRef.make<Snapshot>({
    keys: new Map(),
    projects: new Map(),
  });
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockFor = (key: string) => {
    let lock = locks.get(key);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(key, lock);
    }
    return lock;
  };

  const hostLabel = runtimeHostLabel(platform);

  // Any state other than running ends the session, so nothing cached outlives the runtime it saw.
  const readySessions = new Map<string, ReadySession>();

  const register = (target: Pick<Target, "projectId" | "runtimeId" | "source" | "key">) =>
    SubscriptionRef.update(snapshotRef, (snapshot) => ({
      ...snapshot,
      projects: new Map(snapshot.projects).set(target.projectId, {
        key: target.key,
        runtimeId: target.runtimeId,
        source: target.source,
      }),
    }));

  const setState = Effect.fn("RuntimeService.setState")(function* (
    key: string,
    next: {
      readonly state: RuntimeRunState;
      readonly message?: string;
      readonly pathCheck?: RuntimePathCheckSummary | null;
    },
  ) {
    if (next.state !== "running") readySessions.delete(key);
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(snapshotRef, (snapshot) => {
      const previous = snapshot.keys.get(key);
      const pathCheck =
        next.pathCheck === undefined
          ? next.state === "running"
            ? previous?.pathCheck
            : undefined
          : (next.pathCheck ?? undefined);
      const state: KeyState = {
        state: next.state,
        since: previous?.state === next.state ? previous.since : now,
        ...(next.state === "error" && next.message !== undefined
          ? { message: truncate(next.message) }
          : {}),
        ...(pathCheck === undefined ? {} : { pathCheck }),
      };
      return { ...snapshot, keys: new Map(snapshot.keys).set(key, state) };
    });
  });

  const stateOf = (target: Target) =>
    SubscriptionRef.get(snapshotRef).pipe(
      Effect.map((snapshot) => {
        const key = snapshot.keys.get(target.key);
        return key === undefined ? undefined : wireStateOf(target, key);
      }),
    );

  const runState: RuntimeService["Service"]["runState"] = (runtimeId, projectRoot) =>
    SubscriptionRef.get(snapshotRef).pipe(
      Effect.map((snapshot) => snapshot.keys.get(runtimeKey(runtimeId, projectRoot))?.state),
    );

  const currentState = Effect.fn("RuntimeService.currentState")(function* (target: Target) {
    const state = yield* stateOf(target);
    return yield* state === undefined
      ? Effect.die(new Error("Runtime state is missing after a status check"))
      : Effect.succeed(state);
  });

  const resolveProject = Effect.fn("RuntimeService.resolveProject")(function* (
    projectId: ProjectId,
  ) {
    const row = Option.getOrUndefined(yield* projects.get(projectId).pipe(Effect.orDie));
    if (row === undefined) return undefined;
    const resolution = yield* resolver.resolve({ projectId, workspaceRoot: row.workspaceRoot });
    return { row, resolution };
  });

  const toTarget = (
    row: { readonly workspaceRoot: string; readonly title: string },
    projectId: ProjectId,
    resolution: Extract<ProjectRuntimeResolution, { kind: "runtime" }>,
  ): Target => ({
    projectId,
    projectName: row.title,
    projectRoot: row.workspaceRoot,
    runtimeId: resolution.runtimeId,
    runtime: resolution.runtime,
    source: resolution.source,
    key: runtimeKey(resolution.runtimeId, row.workspaceRoot),
  });

  /** Host projects resolve to `undefined`; a missing runtime fails. */
  const resolveTarget = Effect.fn("RuntimeService.resolveTarget")(function* (projectId: ProjectId) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined || resolved.resolution.kind === "host") return undefined;
    if (resolved.resolution.kind === "missing") {
      return yield* new RuntimeMissingError({
        projectId,
        runtimeId: resolved.resolution.runtimeId,
      });
    }
    const target = toTarget(resolved.row, projectId, resolved.resolution);
    yield* register(target);
    return target;
  });

  const requireTarget = Effect.fn("RuntimeService.requireTarget")(function* (projectId: ProjectId) {
    const target = yield* resolveTarget(projectId);
    return target ?? (yield* new RuntimeNotConfiguredError({ projectId }));
  });

  const commandError = (
    target: Target,
    step: "status" | "start" | "stop",
    details: {
      readonly exitCode: number | null;
      readonly timedOut?: boolean;
      readonly diagnostics?: string | undefined;
    },
  ) =>
    new RuntimeCommandError({
      runtimeId: target.runtimeId,
      displayName: target.runtime.displayName,
      step,
      exitCode: details.exitCode,
      timedOut: details.timedOut ?? false,
      ...(details.diagnostics === undefined ? {} : { diagnostics: details.diagnostics }),
    });

  const runCommand = Effect.fn("RuntimeService.runCommand")(function* (
    target: Target,
    step: "status" | "start" | "stop",
    command: ProjectRuntimeCommand,
    defaultTimeoutSeconds: number,
  ) {
    const expanded = expandProjectRuntimeArgs(
      command.args,
      projectRuntimePlaceholderValues(
        target.projectRoot,
        target.runtime.pathMap,
        target.projectRoot,
      ),
    );
    if (expanded._tag === "Missing") {
      return yield* commandError(target, step, {
        exitCode: null,
        diagnostics: `Unknown placeholders: ${expanded.placeholders.join(", ")}`,
      });
    }
    const output = yield* runner
      .run({
        command: expanded.args[0]!,
        args: expanded.args.slice(1),
        timeout: Duration.seconds(command.timeoutSeconds ?? defaultTimeoutSeconds),
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 65_536,
        outputMode: "truncate",
      })
      .pipe(
        Effect.mapError((error) =>
          commandError(target, step, { exitCode: null, diagnostics: describeRunError(error) }),
        ),
      );
    if (output.timedOut)
      return yield* commandError(target, step, { exitCode: null, timedOut: true });
    if (output.code !== 0) {
      return yield* commandError(target, step, {
        exitCode: output.code,
        ...runtimeDiagnostics(output.stderr, output.stdout),
      });
    }
    return output;
  });

  const recordFailure = <A>(target: Target, effect: Effect.Effect<A, RuntimeCommandError>) =>
    effect.pipe(
      Effect.tapError((error) => setState(target.key, { state: "error", message: error.message })),
    );

  const refreshStatus = Effect.fn("RuntimeService.refreshStatus")(function* (target: Target) {
    const output = yield* recordFailure(
      target,
      runCommand(target, "status", target.runtime.status, STATUS_TIMEOUT_SECONDS),
    );
    const state = isRunning(target.runtime, output.stdout)
      ? ("running" as const)
      : ("stopped" as const);
    yield* setState(target.key, { state });
    return state;
  });

  const startRuntime = Effect.fn("RuntimeService.startRuntime")(function* (
    target: Target,
    onProgress: ((event: RuntimeProgressEvent) => Effect.Effect<void>) | undefined,
  ) {
    yield* setState(target.key, { state: "starting" });
    if (onProgress !== undefined) yield* onProgress({ _tag: "starting" });
    yield* recordFailure(
      target,
      runCommand(target, "start", target.runtime.start, START_TIMEOUT_SECONDS),
    );
    const after = yield* refreshStatus(target);
    if (after !== "running") {
      return yield* recordFailure(
        target,
        Effect.fail(
          commandError(target, "start", {
            exitCode: null,
            diagnostics: "The start command finished, but the runtime does not report running.",
          }),
        ),
      );
    }
  });

  const requireStartApproval = Effect.fn("RuntimeService.requireStartApproval")(function* (
    target: Target,
  ) {
    const approved = yield* startApprovals.isApproved({
      projectId: target.projectId,
      runtimeId: target.runtimeId,
    });
    if (approved) return;
    return yield* new RuntimeStartNotApprovedError({
      projectId: target.projectId,
      runtimeId: target.runtimeId,
      displayName: target.runtime.displayName,
    });
  });

  const pathsToCheck = Effect.fn("RuntimeService.pathsToCheck")(function* (
    target: Target,
    extraPaths: ReadonlyArray<{ readonly label: RuntimePathLabel; readonly hostPath: string }>,
  ) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const worktreesDirectory = resolveWorktreesDirectory(
      settings.worktreesDirectory,
      serverConfig.worktreesDir,
      path,
      home,
    );
    return [
      ...(worktreesDirectory === null
        ? []
        : [
            {
              label: "worktrees" as const,
              hostPath: path.join(
                worktreesDirectory,
                path.basename(path.resolve(target.projectRoot)),
              ),
            },
          ]),
      { label: "attachments" as const, hostPath: serverConfig.attachmentsDir },
      ...extraPaths,
    ];
  });

  // Inside the runtime the provider looks under its own home, so a host home maps to `~/`.
  const defaultHomeOf = Effect.fn("RuntimeService.defaultHomeOf")(function* (
    label: ProviderHomeLabel,
  ) {
    const hostPath =
      label === "claudeHome"
        ? yield* resolveClaudeHomePath({ homePath: "" }, hostEnvironment).pipe(
            Effect.provideService(Path.Path, path),
          )
        : path.join(home, ".codex");
    const relative = path.relative(home, hostPath);
    const insideHome = relative !== "" && isWithinRoot(path, hostPath, home);
    return { label, hostPath, ...(insideHome ? { runtimePath: `~/${relative}` } : {}) };
  });

  const checkPaths = Effect.fn("RuntimeService.checkPaths")(function* (
    target: Target,
    paths: ReadonlyArray<{ readonly label: RuntimePathLabel; readonly hostPath: string }>,
    defaultHomes: ReadonlyArray<{
      readonly label: RuntimePathLabel;
      readonly hostPath: string;
      readonly runtimePath?: string;
    }> = [],
  ) {
    const result = yield* runRuntimePathCheck({
      runtime: target.runtime,
      runtimeId: target.runtimeId,
      projectRoot: target.projectRoot,
      paths,
      defaultHomes,
    }).pipe(
      Effect.provideContext(context),
      Effect.tapError((error) => {
        readySessions.delete(target.key);
        return error._tag === "RuntimeUnavailableError"
          ? setState(target.key, { state: "error", message: error.message })
          : setState(target.key, {
              state: "running",
              pathCheck: { status: "failed", message: truncate(error.message) },
            });
      }),
    );
    const checked = {
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      checkedCount: result.checkedCount,
      problems: result.problems,
    };
    if (result.problems.length > 0) {
      readySessions.delete(target.key);
      const error = new RuntimePathCheckError({
        runtimeId: target.runtimeId,
        displayName: target.runtime.displayName,
        projectName: target.projectName,
        hostLabel,
        problems: result.problems,
      });
      yield* setState(target.key, {
        state: "running",
        pathCheck: {
          status: "failed",
          message: truncate(error.message),
          ...checked,
        },
      });
      return { result, error };
    }
    yield* setState(target.key, {
      state: "running",
      pathCheck:
        result.warning === undefined
          ? { status: "ok", ...checked }
          : {
              status: "warning",
              message: truncate(formatWorkdirWarning(target.runtime.displayName, result.warning)),
              ...checked,
            },
    });
    return { result, error: undefined };
  });

  const withLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
    lockFor(key).withPermit(effect);

  const ensureReady: RuntimeService["Service"]["ensureReady"] = Effect.fn(
    "RuntimeService.ensureReady",
  )(function* ({ projectId, extraPaths, defaultHome, onProgress }) {
    const target = yield* resolveTarget(projectId);
    if (target === undefined) return null;
    // A settings change replaces the runtime object, so a session from older settings is dropped.
    const currentSession = () => {
      const session = readySessions.get(target.key);
      if (session === undefined || session.runtime === target.runtime) return session;
      readySessions.delete(target.key);
      return undefined;
    };
    return yield* withLock(
      target.key,
      Effect.gen(function* () {
        let session = currentSession();
        let readyUntil = session?.readyUntil ?? 0;
        if (readyUntil <= (yield* Clock.currentTimeMillis)) {
          if ((yield* refreshStatus(target)) === "stopped") {
            yield* requireStartApproval(target);
            yield* startRuntime(target, onProgress);
          }
          readyUntil = (yield* Clock.currentTimeMillis) + READY_TTL_MS;
          session = currentSession();
        }
        const paths = yield* pathsToCheck(target, extraPaths ?? []);
        const defaultHomes = defaultHome === undefined ? [] : [yield* defaultHomeOf(defaultHome)];
        const pathsKey = [
          ...paths.map((entry) => `${entry.label}\0${entry.hostPath}`),
          ...defaultHomes.map((entry) => `default:${entry.label}\0${entry.hostPath}`),
        ].join("\0");
        let pathCheck = session?.pathChecks.get(pathsKey);
        if (pathCheck === undefined) {
          if (onProgress !== undefined) yield* onProgress({ _tag: "checkingPaths" });
          const { result, error } = yield* checkPaths(target, paths, defaultHomes);
          if (error !== undefined) return yield* error;
          pathCheck = result;
        }
        // A failure or worktree change reported while this ran replaced the session: keep that.
        if (readySessions.get(target.key) === session) {
          readySessions.set(target.key, {
            runtime: target.runtime,
            readyUntil,
            pathChecks: new Map(session?.pathChecks).set(pathsKey, pathCheck),
          });
        }
        return {
          runtimeId: target.runtimeId,
          runtime: target.runtime,
          source: target.source,
          projectRoot: target.projectRoot,
          runtimeProjectRoot: toRuntimePath(target.runtime.pathMap, target.projectRoot),
          pathCheck,
        } satisfies RuntimeReady;
      }),
    );
  });

  const start: RuntimeService["Service"]["start"] = Effect.fn("RuntimeService.start")(
    function* (projectId) {
      const target = yield* requireTarget(projectId);
      return yield* withLock(
        target.key,
        Effect.gen(function* () {
          readySessions.delete(target.key);
          if ((yield* refreshStatus(target)) === "stopped") yield* startRuntime(target, undefined);
          return yield* currentState(target);
        }),
      );
    },
  );

  const stop: RuntimeService["Service"]["stop"] = Effect.fn("RuntimeService.stop")(
    function* (projectId) {
      const target = yield* requireTarget(projectId);
      const stopCommand = target.runtime.stop;
      if (stopCommand === undefined) {
        return yield* commandError(target, "stop", {
          exitCode: null,
          diagnostics: "No stop command is configured for this runtime.",
        });
      }
      return yield* withLock(
        target.key,
        Effect.gen(function* () {
          readySessions.delete(target.key);
          yield* recordFailure(
            target,
            runCommand(target, "stop", stopCommand, STOP_TIMEOUT_SECONDS),
          );
          yield* refreshStatus(target);
          return yield* currentState(target);
        }),
      );
    },
  );

  const check: RuntimeService["Service"]["check"] = Effect.fn("RuntimeService.check")(
    function* (projectId) {
      const target = yield* requireTarget(projectId);
      return yield* withLock(
        target.key,
        Effect.gen(function* () {
          if ((yield* refreshStatus(target)) === "running") {
            yield* checkPaths(target, yield* pathsToCheck(target, []));
          }
          return yield* currentState(target);
        }),
      );
    },
  );

  const getProjectRuntime: RuntimeService["Service"]["getProjectRuntime"] = Effect.fn(
    "RuntimeService.getProjectRuntime",
  )(function* (projectId) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined) return null;
    const { resolution, row } = resolved;
    if (resolution.kind !== "runtime") return { resolution, state: undefined };
    return { resolution, state: yield* stateOf(toTarget(row, projectId, resolution)) };
  });

  const checkRuntime: RuntimeService["Service"]["checkRuntime"] = Effect.fn(
    "RuntimeService.checkRuntime",
  )(function* ({ runtimeId, projectId, checkPaths: shouldCheckPaths }) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const runtime = projectRuntimeById(settings.runtimes, runtimeId);
    if (runtime === undefined) return { status: { _tag: "NotConfigured" } };
    const row = Option.getOrUndefined(yield* projects.get(projectId).pipe(Effect.orDie));
    const failed = (detail: string, exitCode?: number | null) =>
      ({
        status: {
          _tag: "Failed",
          detail: tail(detail),
          ...(exitCode === undefined || exitCode === null ? {} : { exitCode }),
        },
        ...(shouldCheckPaths ? { pathCheck: { _tag: "SkippedStatusFailed" } } : {}),
      }) satisfies ProjectRuntimeCheckResult;
    if (row === undefined) return failed("The project was not found.");

    const target = toTarget(row, projectId, {
      kind: "runtime",
      source: "chosen",
      runtimeId,
      runtime,
    });
    const statusOutcome = yield* runCommand(
      target,
      "status",
      runtime.status,
      STATUS_TIMEOUT_SECONDS,
    ).pipe(Effect.result);
    if (statusOutcome._tag === "Failure") {
      return failed(statusOutcome.failure.message, statusOutcome.failure.exitCode);
    }
    if (!isRunning(runtime, statusOutcome.success.stdout)) {
      return {
        status: { _tag: "Stopped" },
        ...(shouldCheckPaths ? { pathCheck: { _tag: "SkippedNotRunning" } } : {}),
      };
    }
    if (!shouldCheckPaths) return { status: { _tag: "Running" } };

    const pathOutcome = yield* runRuntimePathCheck({
      runtime,
      runtimeId,
      projectRoot: target.projectRoot,
      paths: yield* pathsToCheck(target, []),
    }).pipe(Effect.provideContext(context), Effect.result);
    if (pathOutcome._tag === "Failure") return failed(pathOutcome.failure.message);
    return {
      status: { _tag: "Running" },
      pathCheck: {
        _tag: "Checked",
        ok: pathOutcome.success.problems.length === 0,
        ...pathOutcome.success,
      },
    };
  });

  const detectRuntime: RuntimeService["Service"]["detectRuntime"] = Effect.fn(
    "RuntimeService.detectRuntime",
  )(function* (projectId) {
    const row = Option.getOrUndefined(yield* projects.get(projectId).pipe(Effect.orDie));
    if (row === undefined) return { _tag: "ProjectNotFound" };
    const detected = yield* resolver.detect({ workspaceRoot: row.workspaceRoot });
    return detected === null
      ? { _tag: "NoMatch" }
      : { _tag: "Matched", runtimeId: detected.runtimeId, detectPath: detected.detectPath };
  });

  const refreshInBackground = (target: Target) =>
    lockFor(target.key).withPermitsIfAvailable(1)(refreshStatus(target)).pipe(Effect.ignore);

  const reportExecExit: RuntimeService["Service"]["reportExecExit"] = Effect.fn(
    "RuntimeService.reportExecExit",
  )(function* ({ projectId, code, stderr }) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined || resolved.resolution.kind !== "runtime") return;
    const target = toTarget(resolved.row, projectId, resolved.resolution);
    if (!isRuntimeFailureExit(target.runtime, code)) return;
    const error = new RuntimeUnavailableError({
      runtimeId: target.runtimeId,
      displayName: target.runtime.displayName,
      exitCode: code!,
      ...runtimeDiagnostics(stderr),
    });
    yield* register(target);
    yield* setState(target.key, { state: "error", message: error.message });
    yield* refreshInBackground(target).pipe(Effect.forkIn(scope));
    return yield* error;
  });

  const reportWorktreeChange: RuntimeService["Service"]["reportWorktreeChange"] = Effect.fn(
    "RuntimeService.reportWorktreeChange",
  )(function* (projectId) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined || resolved.resolution.kind !== "runtime") return;
    const key = runtimeKey(resolved.resolution.runtimeId, resolved.row.workspaceRoot);
    const session = readySessions.get(key);
    if (session !== undefined) readySessions.set(key, { ...session, pathChecks: new Map() });
  });

  const refresh = Effect.gen(function* () {
    const rows = yield* projects.list().pipe(Effect.orDie);
    const resolved = yield* Effect.forEach(
      rows,
      (row) =>
        resolver
          .resolve({ projectId: row.projectId, workspaceRoot: row.workspaceRoot })
          .pipe(Effect.map((resolution) => ({ row, resolution }))),
      { concurrency: REFRESH_CONCURRENCY },
    );

    const active = new Map<ProjectId, ProjectEntry>();
    const targets = new Map<string, Target>();
    const missing = new Map<string, string>();
    for (const { row, resolution } of resolved) {
      if (resolution.kind === "host") continue;
      if (resolution.kind === "missing") {
        const key = runtimeKey(resolution.runtimeId, row.workspaceRoot);
        active.set(row.projectId, { key, runtimeId: resolution.runtimeId, source: "chosen" });
        missing.set(
          key,
          new RuntimeMissingError({
            projectId: row.projectId,
            runtimeId: resolution.runtimeId,
          }).message,
        );
        continue;
      }
      const target = toTarget(row, row.projectId, resolution);
      active.set(row.projectId, {
        key: target.key,
        runtimeId: target.runtimeId,
        source: target.source,
      });
      targets.set(target.key, target);
    }

    yield* SubscriptionRef.update(snapshotRef, (snapshot) => {
      const activeKeys = new Set([...active.values()].map((entry) => entry.key));
      return {
        projects: active,
        keys: new Map([...snapshot.keys].filter(([key]) => activeKeys.has(key))),
      };
    });
    for (const [key, message] of missing) yield* setState(key, { state: "error", message });
    yield* Effect.forEach(targets.values(), refreshInBackground, {
      concurrency: REFRESH_CONCURRENCY,
      discard: true,
    });
  });

  const streamStates = yield* Stream.merge(
    SubscriptionRef.changes(snapshotRef).pipe(Stream.map(toWireStates)),
    Stream.merge(
      Stream.fromEffectSchedule(refresh, Schedule.spaced(REFRESH_INTERVAL)).pipe(Stream.drain),
      Stream.concat(
        Stream.fromEffect(settingsService.getSettings.pipe(Effect.orDie)),
        settingsService.streamChanges,
      ).pipe(
        Stream.map(resolutionSettingsOf),
        Stream.changes,
        Stream.drop(1),
        Stream.mapEffect(() => refresh),
        Stream.drain,
      ),
    ),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  return RuntimeService.of({
    ensureReady,
    start,
    stop,
    check,
    runState,
    getProjectRuntime,
    reportExecExit,
    reportWorktreeChange,
    checkRuntime,
    detectRuntime,
    refresh,
    streamStates,
  });
});

export const layer = Layer.effect(RuntimeService, make);
