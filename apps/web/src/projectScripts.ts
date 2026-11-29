import {
  MAX_SCRIPT_ID_LENGTH,
  SCRIPT_RUN_COMMAND_PATTERN,
  type KeybindingCommand,
  type ProjectAction,
  type ProjectId,
  type ProjectPromptAction,
  type ProjectScript,
  type ServerSettings,
  type ServerSettingsPatch,
  type T3ProjectFileAction,
} from "@t3tools/contracts";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Schema from "effect/Schema";
const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

interface ProjectScriptInput {
  readonly name: ProjectScript["name"];
  readonly command: ProjectScript["command"];
  readonly icon: ProjectScript["icon"];
  readonly runOnWorktreeCreate: ProjectScript["runOnWorktreeCreate"];
  readonly waitForSetup: boolean;
  readonly runOnSettle: boolean;
  readonly stopOnSettle?: boolean;
  readonly previewUrl: Exclude<ProjectScript["previewUrl"], undefined> | null;
  readonly autoOpenPreview: boolean;
}

export type ProjectActionInput = ProjectScriptInput | Omit<ProjectPromptAction, "id">;

export function buildProjectScript(id: string, input: ProjectActionInput): ProjectAction {
  if ("prompt" in input) {
    return {
      id,
      name: input.name,
      prompt: input.prompt,
      icon: input.icon,
      ...(input.insertOnly ? { insertOnly: true } : {}),
    };
  }
  return {
    id,
    name: input.name,
    command: input.command,
    icon: input.icon,
    runOnWorktreeCreate: input.runOnWorktreeCreate,
    ...(input.runOnWorktreeCreate && input.waitForSetup ? { async: false } : {}),
    ...(input.runOnSettle ? { runOnSettle: true } : {}),
    ...(input.stopOnSettle ? { stopOnSettle: true } : {}),
    ...(input.previewUrl === null
      ? {}
      : {
          previewUrl: input.previewUrl,
          autoOpenPreview: input.autoOpenPreview,
        }),
  };
}

export function releaseClaimedRoles(
  script: ProjectAction,
  saved: ProjectActionInput,
): ProjectAction {
  if ("prompt" in script || "prompt" in saved) return script;
  const releaseSetup = saved.runOnWorktreeCreate && script.runOnWorktreeCreate;
  const releaseSettle = saved.runOnSettle && script.runOnSettle === true;
  if (!releaseSetup && !releaseSettle) return script;
  return {
    ...script,
    ...(releaseSetup ? { runOnWorktreeCreate: false } : {}),
    ...(releaseSettle ? { runOnSettle: false } : {}),
  };
}

function normalizeScriptId(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0) {
    return "script";
  }
  if (cleaned.length <= MAX_SCRIPT_ID_LENGTH) {
    return cleaned;
  }
  return cleaned.slice(0, MAX_SCRIPT_ID_LENGTH).replace(/-+$/g, "") || "script";
}

export function commandForProjectScript(scriptId: string): KeybindingCommand | null {
  const command = `script.${scriptId}.run`;
  return isScriptRunCommand(command) ? command : null;
}

export function projectScriptIdFromCommand(command: string): string | null {
  const trimmed = command.trim();
  if (!isScriptRunCommand(trimmed)) {
    return null;
  }
  const [prefix, , suffix] = SCRIPT_RUN_COMMAND_PATTERN.parts;
  return trimmed.slice(prefix.literal.length, -suffix.literal.length);
}

/** Shortcuts are keyed by script id per environment, so new ids must avoid every project's. */
export function projectScriptIdsInEnvironment(
  settings: ServerSettings,
  environmentProjects: ReadonlyArray<{ id: ProjectId; scripts: readonly ProjectScript[] }>,
): string[] {
  return [
    ...settings.defaultProjectScripts,
    ...(settings.defaultProjectPrompts ?? []),
    ...Object.values(settings.projectSettingsOverrides).flatMap((entry) => [
      ...(entry.defaultProjectScripts ?? []),
      ...(entry.defaultProjectPrompts ?? []),
    ]),
    ...environmentProjects.flatMap((project) => resolveProjectScripts(settings, project)),
  ].map((script) => script.id);
}

export function nextProjectScriptId(name: string, existingIds: Iterable<string>): string {
  const taken = new Set(Array.from(existingIds));
  const baseId = normalizeScriptId(name);
  if (!taken.has(baseId)) return baseId;

  let suffix = 2;
  while (suffix < 10_000) {
    const candidate = `${baseId}-${suffix}`;
    const safeCandidate =
      candidate.length <= MAX_SCRIPT_ID_LENGTH
        ? candidate
        : `${baseId.slice(0, Math.max(1, MAX_SCRIPT_ID_LENGTH - String(suffix).length - 1))}-${suffix}`;
    if (!taken.has(safeCandidate)) {
      return safeCandidate;
    }
    suffix += 1;
  }

  return `${baseId}-${Date.now()}`.slice(0, MAX_SCRIPT_ID_LENGTH);
}

export function primaryProjectScript(actions: readonly ProjectAction[]): ProjectAction | null {
  const scripts = actions.filter((action) => "command" in action);
  const regular = scripts.find((script) => !script.runOnWorktreeCreate && !script.runOnSettle);
  return (
    regular ??
    scripts.find((script) => !script.runOnSettle) ??
    actions.find((action) => "prompt" in action) ??
    null
  );
}

export function projectActionInput(
  action: T3ProjectFileAction | ProjectAction,
): ProjectActionInput {
  const shared = { name: action.name, icon: action.icon ?? "play" } as const;
  return "prompt" in action
    ? { ...shared, prompt: action.prompt, insertOnly: action.insertOnly ?? false }
    : {
        ...shared,
        command: action.command,
        runOnWorktreeCreate: action.runOnWorktreeCreate ?? false,
        waitForSetup: action.runOnWorktreeCreate === true && action.async === false,
        runOnSettle: action.runOnSettle ?? false,
        stopOnSettle: action.stopOnSettle ?? false,
        previewUrl: action.previewUrl ?? null,
        autoOpenPreview: Boolean(action.previewUrl && action.autoOpenPreview),
      };
}

export function importableProjectActions(
  actions: readonly ProjectAction[],
  declared: readonly T3ProjectFileAction[],
  supportsPrompts: boolean,
): readonly T3ProjectFileAction[] {
  return declared.filter(
    (entry) =>
      (supportsPrompts || "command" in entry) &&
      !actions.some(
        (action) =>
          action.name.toLowerCase() === entry.name.toLowerCase() ||
          ("prompt" in action
            ? "prompt" in entry && action.prompt === entry.prompt
            : "command" in entry && action.command === entry.command),
      ),
  );
}

export function projectActionsSettingsPatch(input: {
  settings: ServerSettings;
  projectId?: ProjectId;
  current: readonly ProjectAction[];
  next: readonly ProjectAction[] | null;
  legacyProjectSettings?: boolean;
}): ServerSettingsPatch {
  const { settings, projectId, current, next } = input;
  if (next === null) {
    if (!projectId) {
      return {
        defaultProjectScripts: [],
        ...(settings.defaultProjectPrompts === undefined ? {} : { defaultProjectPrompts: [] }),
      };
    }
    return {
      projectSettingsOverrides: {
        [projectId]: clearProjectSettingsOverrides(settings, projectId, [
          "defaultProjectScripts",
          "defaultProjectPrompts",
        ]),
      },
    };
  }

  const scripts = next.filter((action) => "command" in action);
  const prompts = next.filter((action) => "prompt" in action);
  const previousScripts = current.filter((action) => "command" in action);
  const previousPrompts = current.filter((action) => "prompt" in action);
  const fields = {
    ...(sameActions(previousScripts, scripts) ? {} : { defaultProjectScripts: scripts }),
    ...(sameActions(previousPrompts, prompts) ? {} : { defaultProjectPrompts: prompts }),
  };
  if (!projectId || Object.keys(fields).length === 0) return fields;
  if (input.legacyProjectSettings) return { projectScriptOverrides: { [projectId]: scripts } };
  return {
    projectSettingsOverrides: {
      [projectId]: { ...settings.projectSettingsOverrides[projectId], ...fields },
    },
  };
}

function sameActions(previous: readonly ProjectAction[], next: readonly ProjectAction[]): boolean {
  return (
    previous.length === next.length && previous.every((action, index) => action === next[index])
  );
}
