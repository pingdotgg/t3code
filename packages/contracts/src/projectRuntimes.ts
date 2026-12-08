import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ProjectId } from "./baseSchemas.ts";
import { ProviderInstanceEnvironmentVariableName } from "./providerInstance.ts";

const SLUG_MAX_CHARS = 64;
const SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export const RUN_IN_AUTO = "auto";
export const RUN_IN_HOST = "host";
const RESERVED_RUN_IN_VALUES: ReadonlyArray<string> = [RUN_IN_AUTO, RUN_IN_HOST];

const slugSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SLUG_MAX_CHARS),
  Schema.isPattern(SLUG_PATTERN),
);

export const ProjectRuntimeId = slugSchema.pipe(
  Schema.check(
    Schema.makeFilter((id) => !RESERVED_RUN_IN_VALUES.includes(id), {
      expected: `a runtime id other than "${RUN_IN_AUTO}" or "${RUN_IN_HOST}"`,
    }),
  ),
  Schema.brand("ProjectRuntimeId"),
);
export type ProjectRuntimeId = typeof ProjectRuntimeId.Type;

/** Unbranded so it fits the `t3.json` string field and its "auto" built-in. */
export const RunInSetting = slugSchema;
export type RunInSetting = typeof RunInSetting.Type;

const NonEmptyText = Schema.String.check(Schema.isNonEmpty());
const ArgList = Schema.NonEmptyArray(NonEmptyText);

export const ProjectRuntimeCommand = Schema.Struct({
  args: ArgList,
  timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type ProjectRuntimeCommand = typeof ProjectRuntimeCommand.Type;

const RunningPattern = NonEmptyText.check(
  Schema.makeFilter(
    (pattern) => {
      try {
        return new RegExp(pattern) instanceof RegExp;
      } catch {
        return false;
      }
    },
    { expected: "a valid regular expression" },
  ),
);

export const ProjectRuntimeStatusCommand = Schema.Struct({
  ...ProjectRuntimeCommand.fields,
  runningPattern: RunningPattern,
});
export type ProjectRuntimeStatusCommand = typeof ProjectRuntimeStatusCommand.Type;

export const ProjectRuntimeExec = Schema.Struct({
  args: ArgList,
  ttyArgs: Schema.optionalKey(ArgList),
  cwd: Schema.optionalKey(Schema.Literals(["inner", "args"])),
  env: Schema.optionalKey(
    Schema.Union([Schema.Literal("inner"), Schema.Struct({ flag: NonEmptyText })]),
  ),
  failureExitCode: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  ),
});
export type ProjectRuntimeExec = typeof ProjectRuntimeExec.Type;

export const ProjectRuntimePathMapEntry = Schema.Struct({
  hostPath: Schema.String,
  runtimePath: Schema.String,
});
export type ProjectRuntimePathMapEntry = typeof ProjectRuntimePathMapEntry.Type;

export const ProjectRuntimeRoutes = Schema.Struct({
  agents: Schema.optionalKey(Schema.Boolean),
  terminal: Schema.optionalKey(Schema.Boolean),
  git: Schema.optionalKey(Schema.Literals(["all", "hooks", "none"])),
  gitWhenStopped: Schema.optionalKey(Schema.Literals(["start", "host", "fail"])),
});
export type ProjectRuntimeRoutes = typeof ProjectRuntimeRoutes.Type;

const PanelRunIn = Schema.Literals(["host", "runtime"]);

export const ProjectRuntimePanelAction = Schema.Struct({
  label: NonEmptyText,
  args: ArgList,
  runIn: PanelRunIn,
  confirm: Schema.optionalKey(Schema.String),
  destructive: Schema.optionalKey(Schema.Boolean),
});
export type ProjectRuntimePanelAction = typeof ProjectRuntimePanelAction.Type;

export const ProjectRuntimePanel = Schema.Struct({
  id: slugSchema,
  title: NonEmptyText,
  args: ArgList,
  runIn: PanelRunIn,
  refreshSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  actions: Schema.optionalKey(Schema.Record(slugSchema, ProjectRuntimePanelAction)),
  /** Counts the panel's running and queued rows on the runtime's thread details row. */
  showInThreadDetails: Schema.optionalKey(Schema.Boolean),
});
export type ProjectRuntimePanel = typeof ProjectRuntimePanel.Type;

export const ProjectRuntimeConfig = Schema.Struct({
  displayName: NonEmptyText,
  detect: Schema.optionalKey(Schema.Struct({ paths: Schema.Array(Schema.String) })),
  status: ProjectRuntimeStatusCommand,
  start: ProjectRuntimeCommand,
  stop: Schema.optionalKey(ProjectRuntimeCommand),
  exec: ProjectRuntimeExec,
  hostAddress: Schema.optionalKey(NonEmptyText),
  pathMap: Schema.optionalKey(Schema.Array(ProjectRuntimePathMapEntry)),
  routes: Schema.optionalKey(ProjectRuntimeRoutes),
  providerBinaries: Schema.optionalKey(Schema.Record(Schema.String, NonEmptyText)),
  env: Schema.optionalKey(Schema.Record(ProviderInstanceEnvironmentVariableName, Schema.String)),
  envPassthrough: Schema.optionalKey(Schema.Array(ProviderInstanceEnvironmentVariableName)),
  panels: Schema.optionalKey(Schema.Array(ProjectRuntimePanel)),
});
export type ProjectRuntimeConfig = typeof ProjectRuntimeConfig.Type;

const decodeRuntimeId = Schema.decodeUnknownOption(ProjectRuntimeId);
const decodeRuntimeConfig = Schema.decodeUnknownOption(ProjectRuntimeConfig);

/** Bad entries drop alone, so a hand edit cannot reset the whole settings file. */
export const ProjectRuntimes = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Record(ProjectRuntimeId, Schema.toType(ProjectRuntimeConfig)),
    SchemaTransformation.transform<
      Record<ProjectRuntimeId, ProjectRuntimeConfig>,
      Record<string, unknown>
    >({
      decode: (entries) => {
        const kept: Record<ProjectRuntimeId, ProjectRuntimeConfig> = {};
        for (const [key, value] of Object.entries(entries)) {
          const id = decodeRuntimeId(key);
          const config = decodeRuntimeConfig(value);
          if (Option.isSome(id) && Option.isSome(config)) kept[id.value] = config.value;
        }
        return kept;
      },
      encode: (entries) => entries,
    }),
  ),
);

export const invalidProjectRuntimeIds = (raw: unknown): ReadonlyArray<string> => {
  if (typeof raw !== "object" || raw === null) return [];
  const runtimes = (raw as { readonly runtimes?: unknown }).runtimes;
  if (typeof runtimes !== "object" || runtimes === null || Array.isArray(runtimes)) return [];
  return Object.entries(runtimes).flatMap(([key, value]) =>
    Option.isSome(decodeRuntimeId(key)) && Option.isSome(decodeRuntimeConfig(value)) ? [] : [key],
  );
};

const PROJECT_RUNTIME_FAILURE_CODE_PREFIX = "t3_runtime_";
export const PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE = "t3_runtime_provider_unsupported";
export const PROJECT_RUNTIME_MISSING_CODE = "t3_runtime_missing";
export const PROJECT_RUNTIME_EXEC_FAILED_CODE = "t3_runtime_exec_failed";
export const PROJECT_RUNTIME_START_FAILED_CODE = "t3_runtime_start_failed";
export const PROJECT_RUNTIME_START_NOT_APPROVED_CODE = "t3_runtime_start_not_approved";
export const PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE = "t3_runtime_path_check_failed";

export const isProjectRuntimeFailureCode = (code: string | null | undefined): boolean =>
  typeof code === "string" && code.startsWith(PROJECT_RUNTIME_FAILURE_CODE_PREFIX);

export const ProjectRuntimeTarget = Schema.Struct({
  projectId: ProjectId,
  runtimeId: ProjectRuntimeId,
  /** The project's `workspaceRoot`, never a worktree. */
  projectRoot: Schema.String,
  runtime: ProjectRuntimeConfig,
  /** Set only when T3 points the provider at its own home, which must be shared too. */
  instanceHome: Schema.optional(
    Schema.Struct({
      label: Schema.Literals(["claudeHome", "codexHome"]),
      hostPath: Schema.String,
    }),
  ),
});
export type ProjectRuntimeTarget = typeof ProjectRuntimeTarget.Type;
