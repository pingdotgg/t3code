import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  PROJECT_RUNTIME_EXEC_FAILED_CODE,
  PROJECT_RUNTIME_MISSING_CODE,
  PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE,
  PROJECT_RUNTIME_START_FAILED_CODE,
  PROJECT_RUNTIME_START_NOT_APPROVED_CODE,
} from "./projectRuntimes.ts";

const MAX_TEXT_CHARS = 2_000;
const BoundedText = Schema.String.check(Schema.isMaxLength(MAX_TEXT_CHARS));

export const RuntimeRunState = Schema.Literals(["running", "stopped", "starting", "error"]);
export type RuntimeRunState = typeof RuntimeRunState.Type;

export const RuntimePathProblem = Schema.Struct({
  label: Schema.Literals(["project", "worktrees", "attachments", "claudeHome", "codexHome"]),
  hostPath: Schema.String,
  runtimePath: Schema.String,
  problem: Schema.Literals(["host-missing", "missing", "not-shared"]),
});
export type RuntimePathProblem = typeof RuntimePathProblem.Type;

export const RuntimePathCheckSummary = Schema.Struct({
  status: Schema.Literals(["ok", "warning", "failed"]),
  message: Schema.optionalKey(BoundedText),
  /** Set when the check ran. Older servers omit these three. */
  checkedAt: Schema.optionalKey(IsoDateTime),
  checkedCount: Schema.optionalKey(Schema.Number),
  problems: Schema.optionalKey(Schema.Array(RuntimePathProblem)),
});
export type RuntimePathCheckSummary = typeof RuntimePathCheckSummary.Type;

export const RuntimeProjectState = Schema.Struct({
  projectId: ProjectId,
  runtimeId: TrimmedNonEmptyString,
  state: RuntimeRunState,
  source: Schema.Literals(["auto", "chosen"]),
  /** When `state` last changed. A per-check time would make every refresh push. */
  since: IsoDateTime,
  message: Schema.optionalKey(BoundedText),
  pathCheck: Schema.optionalKey(RuntimePathCheckSummary),
});
export type RuntimeProjectState = typeof RuntimeProjectState.Type;

const withDiagnostics = (summary: string, diagnostics: string | undefined) =>
  diagnostics ? `${summary}\n\n${diagnostics}` : summary;

export class RuntimeNotConfiguredError extends Schema.TaggedError<RuntimeNotConfiguredError>()(
  "RuntimeNotConfiguredError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return "This project runs on the host, not in a runtime.";
  }
}

export class RuntimeMissingError extends Schema.TaggedError<RuntimeMissingError>()(
  "RuntimeMissingError",
  { projectId: ProjectId, runtimeId: Schema.String },
) {
  /** A getter, not a field, so the wire shape is unchanged. */
  get code(): string {
    return PROJECT_RUNTIME_MISSING_CODE;
  }

  override get message(): string {
    return `This project is set to run in "${this.runtimeId}", which isn't configured. Add it in Settings → Runtimes or change the project's Run in setting.`;
  }
}

export class RuntimeCommandError extends Schema.TaggedError<RuntimeCommandError>()(
  "RuntimeCommandError",
  {
    runtimeId: Schema.String,
    displayName: Schema.String,
    step: Schema.Literals(["status", "start", "stop"]),
    exitCode: Schema.NullOr(Schema.Number),
    timedOut: Schema.Boolean,
    diagnostics: Schema.optional(BoundedText),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_START_FAILED_CODE;
  }

  override get message(): string {
    const outcome = this.timedOut
      ? "timed out"
      : this.exitCode === null
        ? "did not run"
        : `exit ${this.exitCode}`;
    return withDiagnostics(
      `${this.displayName} ${this.step} failed (${outcome})`,
      this.diagnostics,
    );
  }
}

export class RuntimeStartNotApprovedError extends Schema.TaggedError<RuntimeStartNotApprovedError>()(
  "RuntimeStartNotApprovedError",
  { projectId: ProjectId, runtimeId: Schema.String, displayName: Schema.String },
) {
  get code(): string {
    return PROJECT_RUNTIME_START_NOT_APPROVED_CODE;
  }

  override get message(): string {
    return `${this.displayName} is stopped. Start it from thread details or the Runtime tab, then try again. T3 Code starts a runtime on its own only after you have started it once for this project.`;
  }
}

export class RuntimeUnavailableError extends Schema.TaggedError<RuntimeUnavailableError>()(
  "RuntimeUnavailableError",
  {
    runtimeId: Schema.String,
    displayName: Schema.String,
    exitCode: Schema.Number,
    diagnostics: Schema.optional(BoundedText),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_EXEC_FAILED_CODE;
  }

  override get message(): string {
    return withDiagnostics(
      `${this.displayName} could not run the command: the runtime itself failed (exit ${this.exitCode}). This is a runtime problem, not a command failure.`,
      this.diagnostics,
    );
  }
}

const PATH_LABEL_TEXT = {
  project: "project folder",
  worktrees: "worktrees folder",
  attachments: "attachments folder",
  claudeHome: "Claude home",
  codexHome: "Codex home",
} as const;

const describePathProblem = (
  error: Pick<RuntimePathCheckError, "projectName" | "displayName" | "hostLabel">,
  problem: RuntimePathProblem,
): string => {
  const subject = PATH_LABEL_TEXT[problem.label];
  if (problem.problem === "host-missing") {
    return `${error.projectName} can't start in ${error.displayName}. The ${subject} doesn't exist. ${error.hostLabel}: ${problem.hostPath} doesn't exist. Fix: create the folder or correct the setting.`;
  }
  const inRuntime = problem.runtimePath === problem.hostPath ? "same path" : problem.runtimePath;
  const state =
    problem.problem === "not-shared"
      ? "exists but empty, which usually means it isn't mounted"
      : "doesn't exist";
  return `${error.projectName} can't start in ${error.displayName}. The ${subject} isn't shared with the runtime. ${error.hostLabel}: ${problem.hostPath}. In the runtime (${inRuntime}): ${state}. Fix: add a bind mount for this folder to the runtime's config and rebuild, or add a path map entry in Settings → Runtimes → ${error.displayName}.`;
};

export class RuntimePathCheckError extends Schema.TaggedError<RuntimePathCheckError>()(
  "RuntimePathCheckError",
  {
    runtimeId: Schema.String,
    displayName: Schema.String,
    projectName: Schema.String,
    hostLabel: Schema.Literals(["Mac", "Host"]),
    problems: Schema.Array(RuntimePathProblem),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE;
  }

  override get message(): string {
    return this.problems.map((problem) => describePathProblem(this, problem)).join("\n\n");
  }
}

export const RuntimeError = Schema.Union([
  RuntimeNotConfiguredError,
  RuntimeMissingError,
  RuntimeCommandError,
  RuntimeStartNotApprovedError,
  RuntimeUnavailableError,
  RuntimePathCheckError,
]);
export type RuntimeError = typeof RuntimeError.Type;

export const RUNTIME_WS_METHODS = {
  runtimesStart: "runtimes.start",
  runtimesStop: "runtimes.stop",
  runtimesCheck: "runtimes.check",
} as const;

const RuntimeActionRpcError = Schema.Union([RuntimeError, EnvironmentAuthorizationError]);
const RuntimeActionPayload = Schema.Struct({ projectId: ProjectId });

export const WsRuntimesStartRpc = Rpc.make(RUNTIME_WS_METHODS.runtimesStart, {
  payload: RuntimeActionPayload,
  success: RuntimeProjectState,
  error: RuntimeActionRpcError,
});

export const WsRuntimesStopRpc = Rpc.make(RUNTIME_WS_METHODS.runtimesStop, {
  payload: RuntimeActionPayload,
  success: RuntimeProjectState,
  error: RuntimeActionRpcError,
});

export const WsRuntimesCheckRpc = Rpc.make(RUNTIME_WS_METHODS.runtimesCheck, {
  payload: RuntimeActionPayload,
  success: RuntimeProjectState,
  error: RuntimeActionRpcError,
});
