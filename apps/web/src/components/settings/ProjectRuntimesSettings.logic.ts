import {
  ProjectRuntimeConfig,
  ProjectRuntimeId,
  ProviderInstanceEnvironmentVariableName,
  RUN_IN_AUTO,
  RUN_IN_HOST,
  RunInSetting,
  type ProjectRuntimeDetectResult,
  type ProjectRuntimePanel,
  type ProjectRuntimePanelAction,
  type ProjectId,
  type ProjectRuntimePreset,
  type RuntimePathProblem,
  type ServerSettings,
  type T3ProjectFile,
} from "@t3tools/contracts";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import {
  resolveProjectFileBackedSetting,
  type ProjectSettingSource,
} from "@t3tools/shared/projectSettings";
import { projectRuntimeById, projectRuntimePathMapProblems } from "@t3tools/shared/projectRuntimes";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

const isRuntimeId = Schema.is(ProjectRuntimeId);
const isSlug = Schema.is(RunInSetting);
const isEnvironmentVariableName = Schema.is(ProviderInstanceEnvironmentVariableName);
const isValidPattern = (pattern: string) => {
  try {
    return RegExp(pattern) instanceof RegExp;
  } catch {
    return false;
  }
};
const decodeRuntimeConfig = Schema.decodeResult(ProjectRuntimeConfig);

export type RouteSwitch = "" | "on" | "off";
export type RoutesGit = "" | "all" | "hooks" | "none";
export type RoutesGitWhenStopped = "" | "start" | "host" | "fail";

export interface RuntimePathMapRowDraft {
  /** Identifies the row while it is edited; never saved. */
  readonly key: string;
  readonly hostPath: string;
  readonly runtimePath: string;
}

export interface RuntimePanelActionDraft {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly args: string;
  readonly runIn: "host" | "runtime";
  readonly confirm: string;
  readonly destructive: boolean;
}

export interface RuntimePanelDraft {
  readonly key: string;
  readonly id: string;
  readonly title: string;
  readonly args: string;
  readonly runIn: "host" | "runtime";
  readonly refreshSeconds: string;
  readonly showInThreadDetails: boolean;
  readonly actions: ReadonlyArray<RuntimePanelActionDraft>;
}

/**
 * Strings and booleans only. A field that is unset is `""` or `null`, never a default, so what
 * the user saves is exactly what they set.
 */
export interface ProjectRuntimeDraft {
  readonly displayName: string;
  readonly detectPaths: string;
  readonly statusArgs: string;
  readonly statusTimeoutSeconds: string;
  readonly statusRunningPattern: string;
  readonly startArgs: string;
  readonly startTimeoutSeconds: string;
  readonly stopArgs: string;
  readonly stopTimeoutSeconds: string;
  readonly execArgs: string;
  readonly execTtyArgs: string;
  readonly execCwd: "" | "inner" | "args";
  readonly execEnv: "" | "inner" | "flag";
  readonly execEnvFlag: string;
  readonly execFailureExitCode: string;
  readonly hostAddress: string;
  /** `null` leaves the key out; `[]` saves an empty map. */
  readonly pathMap: ReadonlyArray<RuntimePathMapRowDraft> | null;
  readonly routesAgents: RouteSwitch;
  readonly routesTerminal: RouteSwitch;
  readonly routesGit: RoutesGit;
  readonly routesGitWhenStopped: RoutesGitWhenStopped;
  /** `driverKind=command` lines. */
  readonly providerBinaries: string | null;
  /** `KEY=VALUE` lines. */
  readonly env: string | null;
  readonly envPassthrough: string | null;
  readonly panels: ReadonlyArray<RuntimePanelDraft>;
}

let draftKeyCounter = 0;
const newDraftKey = () => `new-${(draftKeyCounter += 1)}`;

export const newPathMapRowDraft = (): RuntimePathMapRowDraft => ({
  key: newDraftKey(),
  hostPath: "",
  runtimePath: "",
});

export const newPanelActionDraft = (): RuntimePanelActionDraft => ({
  key: newDraftKey(),
  id: "",
  label: "",
  args: "",
  runIn: "runtime",
  confirm: "",
  destructive: false,
});

export const newPanelDraft = (): RuntimePanelDraft => ({
  key: newDraftKey(),
  id: "",
  title: "",
  args: "",
  runIn: "runtime",
  refreshSeconds: "",
  showInThreadDetails: false,
  actions: [],
});

/** Only fully blank lines go; every other line is kept as typed, edge spaces included. */
export function argLinesFromText(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim() !== "");
}

type NonEmptyArgs = readonly [string, ...string[]];

const nonEmptyArgs = (args: ReadonlyArray<string>): NonEmptyArgs | undefined =>
  args.length === 0 ? undefined : (args as unknown as NonEmptyArgs);

const linesToText = (lines: ReadonlyArray<string>) => lines.join("\n");

const trimmedLines = (text: string) => argLinesFromText(text).map((line) => line.trim());

const routeSwitchFromValue = (value: boolean | undefined): RouteSwitch =>
  value === undefined ? "" : value ? "on" : "off";

export function draftFromRuntime(config: ProjectRuntimeConfig): ProjectRuntimeDraft {
  const env = config.exec.env;
  return {
    displayName: config.displayName,
    detectPaths: linesToText(config.detect?.paths ?? []),
    statusArgs: linesToText(config.status.args),
    statusTimeoutSeconds: config.status.timeoutSeconds?.toString() ?? "",
    statusRunningPattern: config.status.runningPattern,
    startArgs: linesToText(config.start.args),
    startTimeoutSeconds: config.start.timeoutSeconds?.toString() ?? "",
    stopArgs: linesToText(config.stop?.args ?? []),
    stopTimeoutSeconds: config.stop?.timeoutSeconds?.toString() ?? "",
    execArgs: linesToText(config.exec.args),
    execTtyArgs: linesToText(config.exec.ttyArgs ?? []),
    execCwd: config.exec.cwd ?? "",
    execEnv: env === undefined ? "" : env === "inner" ? "inner" : "flag",
    execEnvFlag: typeof env === "object" ? env.flag : "",
    execFailureExitCode: config.exec.failureExitCode?.toString() ?? "",
    hostAddress: config.hostAddress ?? "",
    pathMap:
      config.pathMap === undefined
        ? null
        : config.pathMap.map((entry, index) => ({ key: `path-${index}`, ...entry })),
    routesAgents: routeSwitchFromValue(config.routes?.agents),
    routesTerminal: routeSwitchFromValue(config.routes?.terminal),
    routesGit: config.routes?.git ?? "",
    routesGitWhenStopped: config.routes?.gitWhenStopped ?? "",
    providerBinaries:
      config.providerBinaries === undefined
        ? null
        : linesToText(Object.entries(config.providerBinaries).map(([k, v]) => `${k}=${v}`)),
    env:
      config.env === undefined
        ? null
        : linesToText(Object.entries(config.env).map(([k, v]) => `${k}=${v}`)),
    envPassthrough: config.envPassthrough === undefined ? null : linesToText(config.envPassthrough),
    panels: (config.panels ?? []).map((panel, panelIndex) => ({
      key: `panel-${panelIndex}`,
      id: panel.id,
      title: panel.title,
      args: linesToText(panel.args),
      runIn: panel.runIn,
      refreshSeconds: panel.refreshSeconds?.toString() ?? "",
      showInThreadDetails: panel.showInThreadDetails ?? false,
      actions: Object.entries(panel.actions ?? {}).map(([id, action]) => ({
        key: `action-${id}`,
        id,
        label: action.label,
        args: linesToText(action.args),
        runIn: action.runIn,
        confirm: action.confirm ?? "",
        destructive: action.destructive ?? false,
      })),
    })),
  };
}

const withoutKeys = (_name: string, value: unknown) => (_name === "key" ? undefined : value);

export const runtimeDraftsEqual = (a: ProjectRuntimeDraft, b: ProjectRuntimeDraft) =>
  JSON.stringify(a, withoutKeys) === JSON.stringify(b, withoutKeys);

/** Keyed by field path, such as `exec.args` or `panels.0.actions.1.label`. */
export type ProjectRuntimeDraftIssues = Readonly<Record<string, string>>;

const parseWholeNumber = (
  text: string,
  limits: { readonly min: number; readonly max?: number },
  resolve: MessageResolver,
): Result.Result<number | undefined, string> => {
  const trimmed = text.trim();
  if (trimmed === "") return Result.succeed(undefined);
  if (!/^\d+$/.test(trimmed)) return Result.fail(resolve(msg("Enter a whole number.")));
  const value = Number(trimmed);
  if (value < limits.min || (limits.max !== undefined && value > limits.max)) {
    return Result.fail(
      limits.max === undefined
        ? resolve(msg`Enter a number of ${{ min: limits.min }} or more.`)
        : resolve(msg`Enter a number from ${{ min: limits.min }} to ${{ max: limits.max }}.`),
    );
  }
  return Result.succeed(value);
};

const splitAssignments = (text: string) =>
  argLinesFromText(text).map((line) => {
    const index = line.indexOf("=");
    return index <= 0
      ? ({ ok: false, line } as const)
      : ({ ok: true, key: line.slice(0, index).trim(), value: line.slice(index + 1) } as const);
  });

/** The settings entry a draft saves, or every field that blocks it, one message each. */
export function runtimeFromDraft(
  draft: ProjectRuntimeDraft,
  resolve: MessageResolver = m,
): Result.Result<ProjectRuntimeConfig, ProjectRuntimeDraftIssues> {
  const issues: Record<string, string> = {};
  const issue = (key: string, message: string) => {
    issues[key] ??= message;
  };
  const number = (
    key: string,
    text: string,
    limits: { readonly min: number; readonly max?: number },
  ) => {
    const parsed = parseWholeNumber(text, limits, resolve);
    if (Result.isFailure(parsed)) {
      issue(key, parsed.failure);
      return undefined;
    }
    return parsed.success;
  };
  const requiredArgs = (key: string, text: string) => {
    const args = argLinesFromText(text);
    if (args.length === 0) issue(key, resolve(msg("Enter at least one argument.")));
    return args as unknown as NonEmptyArgs;
  };
  const slug = (key: string, text: string) => {
    const id = text.trim();
    if (!isSlug(id)) {
      issue(
        key,
        resolve(msg("Start with a letter, then use letters, digits, - and _ (up to 64).")),
      );
    }
    return id;
  };

  const displayName = draft.displayName.trim();
  if (displayName === "") issue("displayName", resolve(msg("Enter a name.")));

  const statusArgs = requiredArgs("status.args", draft.statusArgs);
  const statusTimeout = number("status.timeoutSeconds", draft.statusTimeoutSeconds, { min: 1 });
  const runningPattern = draft.statusRunningPattern;
  if (runningPattern === "") {
    issue("status.runningPattern", resolve(msg("Enter a running pattern.")));
  } else {
    if (!isValidPattern(runningPattern)) {
      issue("status.runningPattern", resolve(msg("Enter a valid regular expression.")));
    }
  }

  const startArgs = requiredArgs("start.args", draft.startArgs);
  const startTimeout = number("start.timeoutSeconds", draft.startTimeoutSeconds, { min: 1 });

  const stopArgs = nonEmptyArgs(argLinesFromText(draft.stopArgs));
  const stopTimeout = number("stop.timeoutSeconds", draft.stopTimeoutSeconds, { min: 1 });
  if (stopArgs === undefined && stopTimeout !== undefined) {
    issue("stop.timeoutSeconds", resolve(msg("Add stop arguments, or clear the timeout.")));
  }

  const execArgs = requiredArgs("exec.args", draft.execArgs);
  const execTtyArgs = nonEmptyArgs(argLinesFromText(draft.execTtyArgs));
  const failureExitCode = number("exec.failureExitCode", draft.execFailureExitCode, {
    min: 0,
    max: 255,
  });
  const envFlag = draft.execEnvFlag.trim();
  if (draft.execEnv === "flag" && envFlag === "") {
    issue("exec.envFlag", resolve(msg("Enter the flag that passes an environment variable.")));
  }

  const detectPaths = trimmedLines(draft.detectPaths);

  const pathMap = draft.pathMap
    ?.filter((row) => row.hostPath.trim() !== "" || row.runtimePath.trim() !== "")
    .map((row) => ({ hostPath: row.hostPath.trim(), runtimePath: row.runtimePath.trim() }));
  if (pathMap !== undefined) {
    const problems = projectRuntimePathMapProblems(displayName, pathMap);
    if (problems.length > 0) issue("pathMap", problems.join("\n"));
  }

  const keyValues = (key: string, text: string | null, lineIssue: (line: string) => string) => {
    if (text === null) return undefined;
    const entries: Array<readonly [string, string]> = [];
    for (const entry of splitAssignments(text)) {
      if (!entry.ok) {
        issue(key, lineIssue(entry.line));
        continue;
      }
      entries.push([entry.key, entry.value]);
    }
    return entries;
  };

  const binaries = keyValues("providerBinaries", draft.providerBinaries, (line) =>
    resolve(
      msg`Write each provider as driver=command, as in claudeAgent=claude. Fix "${{ line }}".`,
    ),
  );
  const binaryEntries = binaries?.map(([kind, command]) => [kind, command.trim()] as const);
  if (binaryEntries?.some(([, command]) => command === "")) {
    issue(
      "providerBinaries",
      resolve(msg("Give every provider a command, as in claudeAgent=claude.")),
    );
  }

  const env = keyValues("env", draft.env, (line) =>
    resolve(msg`Write each variable as NAME=value. Fix "${{ line }}".`),
  );
  if (env?.some(([name]) => !isEnvironmentVariableName(name))) {
    issue(
      "env",
      resolve(msg("Use letters, digits and _ in variable names, not starting with a digit.")),
    );
  }

  const passthrough =
    draft.envPassthrough === null ? undefined : trimmedLines(draft.envPassthrough);
  if (passthrough?.some((name) => !isEnvironmentVariableName(name))) {
    issue(
      "envPassthrough",
      resolve(msg("Use letters, digits and _ in variable names, not starting with a digit.")),
    );
  }

  const panelIds = new Set<string>();
  const panels = draft.panels.map((panel, panelIndex): ProjectRuntimePanel => {
    const prefix = `panels.${panelIndex}`;
    const id = slug(`${prefix}.id`, panel.id);
    if (panelIds.has(id)) issue(`${prefix}.id`, resolve(msg("Panel ids must be unique.")));
    panelIds.add(id);
    const title = panel.title.trim();
    if (title === "") issue(`${prefix}.title`, resolve(msg("Enter a title.")));
    const args = requiredArgs(`${prefix}.args`, panel.args);
    const refreshSeconds = number(`${prefix}.refreshSeconds`, panel.refreshSeconds, { min: 1 });

    const actionIds = new Set<string>();
    const actions: Record<string, ProjectRuntimePanelAction> = {};
    panel.actions.forEach((action, actionIndex) => {
      const actionPrefix = `${prefix}.actions.${actionIndex}`;
      const actionId = slug(`${actionPrefix}.id`, action.id);
      if (actionIds.has(actionId)) {
        issue(`${actionPrefix}.id`, resolve(msg("Action ids must be unique within a panel.")));
      }
      actionIds.add(actionId);
      const label = action.label.trim();
      if (label === "") issue(`${actionPrefix}.label`, resolve(msg("Enter a label.")));
      actions[actionId] = {
        label,
        args: requiredArgs(`${actionPrefix}.args`, action.args),
        runIn: action.runIn,
        ...(action.confirm.trim() === "" ? {} : { confirm: action.confirm }),
        ...(action.destructive ? { destructive: true } : {}),
      };
    });

    return {
      id,
      title,
      args,
      runIn: panel.runIn,
      ...(refreshSeconds === undefined ? {} : { refreshSeconds }),
      ...(panel.actions.length === 0 ? {} : { actions }),
      ...(panel.showInThreadDetails ? { showInThreadDetails: true } : {}),
    };
  });

  const routes = {
    ...(draft.routesAgents === "" ? {} : { agents: draft.routesAgents === "on" }),
    ...(draft.routesTerminal === "" ? {} : { terminal: draft.routesTerminal === "on" }),
    ...(draft.routesGit === "" ? {} : { git: draft.routesGit }),
    ...(draft.routesGitWhenStopped === "" ? {} : { gitWhenStopped: draft.routesGitWhenStopped }),
  };

  const config: ProjectRuntimeConfig = {
    displayName,
    ...(detectPaths.length === 0 ? {} : { detect: { paths: detectPaths } }),
    status: {
      args: statusArgs,
      ...(statusTimeout === undefined ? {} : { timeoutSeconds: statusTimeout }),
      runningPattern,
    },
    start: {
      args: startArgs,
      ...(startTimeout === undefined ? {} : { timeoutSeconds: startTimeout }),
    },
    ...(stopArgs === undefined
      ? {}
      : {
          stop: {
            args: stopArgs,
            ...(stopTimeout === undefined ? {} : { timeoutSeconds: stopTimeout }),
          },
        }),
    exec: {
      args: execArgs,
      ...(execTtyArgs === undefined ? {} : { ttyArgs: execTtyArgs }),
      ...(draft.execCwd === "" ? {} : { cwd: draft.execCwd }),
      ...(draft.execEnv === ""
        ? {}
        : { env: draft.execEnv === "inner" ? "inner" : { flag: envFlag } }),
      ...(failureExitCode === undefined ? {} : { failureExitCode }),
    },
    ...(draft.hostAddress.trim() === "" ? {} : { hostAddress: draft.hostAddress.trim() }),
    ...(pathMap === undefined ? {} : { pathMap }),
    ...(Object.keys(routes).length === 0 ? {} : { routes }),
    ...(binaryEntries === undefined ? {} : { providerBinaries: Object.fromEntries(binaryEntries) }),
    ...(env === undefined ? {} : { env: Object.fromEntries(env) }),
    ...(passthrough === undefined ? {} : { envPassthrough: passthrough }),
    ...(panels.length === 0 ? {} : { panels }),
  };

  if (Object.keys(issues).length > 0) return Result.fail(issues);
  const decoded = decodeRuntimeConfig(config);
  return Result.isFailure(decoded)
    ? Result.fail({ form: decoded.failure.message })
    : Result.succeed(decoded.success);
}

function projectRuntimeIdFromName(name: string): ProjectRuntimeId | null {
  const slug = foldLatinDiacritics(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return isRuntimeId(slug) ? slug : null;
}

/** Names with no usable slug (or the reserved `auto` and `host`) take the first free id built from the preset's. */
function fallbackProjectRuntimeId(
  presetId: string,
  existingIds: ReadonlySet<string>,
): ProjectRuntimeId | null {
  for (let n = 1; n < 100; n += 1) {
    const candidate = n === 1 ? presetId : `${presetId}-${n}`;
    if (isRuntimeId(candidate) && !existingIds.has(candidate)) return candidate;
  }
  return null;
}

export interface AddProjectRuntimeIssues {
  readonly name?: string;
}

export function runtimeFromAddDraft(
  input: { readonly name: string; readonly preset: ProjectRuntimePreset },
  existingIds: ReadonlySet<string>,
  resolve: MessageResolver = m,
): Result.Result<
  { readonly id: ProjectRuntimeId; readonly config: ProjectRuntimeConfig },
  AddProjectRuntimeIssues
> {
  const displayName = input.name.trim();
  if (displayName === "") return Result.fail({ name: resolve(msg("Enter a name.")) });
  const fromName = projectRuntimeIdFromName(displayName);
  if (fromName !== null && existingIds.has(fromName)) {
    return Result.fail({ name: resolve(msg("A runtime with this name exists.")) });
  }
  const id = fromName ?? fallbackProjectRuntimeId(input.preset.id, existingIds);
  if (id === null) return Result.fail({ name: resolve(msg("Enter a different name.")) });
  return Result.succeed({ id, config: { ...input.preset.runtime, displayName } });
}

export type RunInDetect =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Failed" }
  | ProjectRuntimeDetectResult;

export interface RunInOption {
  readonly value: string;
  readonly label: string;
}

export interface RunInStatus {
  readonly kind: "picked" | "host" | "failed" | "missing";
  readonly text: string;
}

export interface RunInPresentation {
  readonly options: ReadonlyArray<RunInOption>;
  readonly status: RunInStatus | null;
}

export function runInPresentation(
  input: {
    readonly value: string;
    readonly runtimes: Readonly<Record<string, ProjectRuntimeConfig>> | undefined;
    readonly detect: RunInDetect;
    readonly environmentLabel: string;
  },
  resolve: MessageResolver = m,
): RunInPresentation {
  const runtimes = input.runtimes ?? {};
  const matchedName =
    input.detect._tag === "Matched"
      ? (projectRuntimeById(runtimes, input.detect.runtimeId)?.displayName ??
        input.detect.runtimeId)
      : null;
  const autoLabel =
    input.detect._tag === "Matched"
      ? resolve(msg`Auto · ${{ name: matchedName ?? "" }}`)
      : input.detect._tag === "NoMatch"
        ? resolve(msg({ context: "runs on the host" })`Auto · Host`)
        : resolve(msg({ context: "runtime is picked automatically" })`Auto`);

  const missing =
    input.value !== RUN_IN_AUTO &&
    input.value !== RUN_IN_HOST &&
    projectRuntimeById(runtimes, input.value) === undefined
      ? input.value
      : null;
  const options: RunInOption[] = [
    { value: RUN_IN_AUTO, label: autoLabel },
    { value: RUN_IN_HOST, label: resolve(msg({ context: "run on this machine" })`Host`) },
    ...Object.entries(runtimes)
      .map(([value, runtime]) => ({ value, label: runtime.displayName }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    ...(missing === null
      ? []
      : [{ value: missing, label: resolve(msg`${{ id: missing }} (not configured)`) }]),
  ];

  const status = ((): RunInStatus | null => {
    if (missing !== null) {
      return {
        kind: "missing",
        text: resolve(
          msg`No runtime named ${{ id: missing }} on ${{ label: input.environmentLabel }}. Add it in Settings → Runtimes.`,
        ),
      };
    }
    if (input.value !== RUN_IN_AUTO) return null;
    switch (input.detect._tag) {
      case "Matched":
        return {
          kind: "picked",
          text: resolve(msg`Picked by Auto (${{ path: input.detect.detectPath }})`),
        };
      case "NoMatch":
        return { kind: "host", text: resolve(msg("No runtime matched, so it runs on the host.")) };
      case "ProjectNotFound":
      case "Failed":
        return { kind: "failed", text: resolve(msg("Could not check which runtime Auto picks.")) };
      case "Pending":
        return null;
    }
  })();

  return { options, status };
}

/** The fix for a path that is not shared, in the user's terms. */
export function runtimePathProblemFix(
  problem: RuntimePathProblem["problem"],
  resolve: MessageResolver = m,
): string {
  return problem === "host-missing"
    ? resolve(msg("Create the folder, or correct the setting that points to it."))
    : resolve(
        msg(
          "Add a bind mount for this folder at the same path and rebuild, or add a path map entry.",
        ),
      );
}

/** In settings order, which is the order Auto tries them in. */
export const runtimeEntries = (
  runtimes: Readonly<Record<string, ProjectRuntimeConfig>> | undefined,
): ReadonlyArray<readonly [ProjectRuntimeId, ProjectRuntimeConfig]> =>
  Object.entries(runtimes ?? {}) as Array<[ProjectRuntimeId, ProjectRuntimeConfig]>;

/** Same order as the server: project override, then settings, then the project's t3.json, then Auto. */
export function resolveProjectRunIn(
  settings: Pick<ServerSettings, "runIn" | "projectSettingsOverrides">,
  projectId: ProjectId,
  projectFile: T3ProjectFile | null,
): {
  readonly value: string;
  readonly inheritedValue: string;
  readonly source: ProjectSettingSource;
} {
  const inherited = resolveProjectFileBackedSetting("runIn", settings.runIn, projectFile);
  const override = settings.projectSettingsOverrides[projectId]?.runIn;
  return override === undefined || override === null
    ? { value: inherited.value, inheritedValue: inherited.value, source: inherited.source }
    : { value: override, inheritedValue: inherited.value, source: "project" };
}
