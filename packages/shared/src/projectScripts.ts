import type {
  ProjectAction,
  ProjectId,
  ProjectPromptAction,
  ProjectScript,
  ServerSettings,
} from "@t3tools/contracts";

type ProjectScriptSettings = Pick<
  ServerSettings,
  | "defaultProjectScripts"
  | "projectScriptOverrides"
  | "projectSettingsOverrides"
  | "projectSettingsFolded"
>;

export function resolveProjectScripts(
  settings: ProjectScriptSettings,
  project: { id: ProjectId; scripts: readonly ProjectScript[] },
): readonly ProjectScript[] {
  const override = settings.projectSettingsOverrides[project.id]?.defaultProjectScripts;
  if (override !== undefined) return override;
  if (settings.projectSettingsFolded) return settings.defaultProjectScripts;
  const legacy = settings.projectScriptOverrides[project.id];
  if (legacy === null) return settings.defaultProjectScripts;
  return legacy ?? (project.scripts.length > 0 ? project.scripts : settings.defaultProjectScripts);
}

const NO_PROMPT_ACTIONS: readonly ProjectPromptAction[] = [];

export function resolveProjectPromptActions(
  settings: Pick<ServerSettings, "defaultProjectPrompts" | "projectSettingsOverrides">,
  projectId: ProjectId,
): readonly ProjectPromptAction[] {
  return (
    settings.projectSettingsOverrides[projectId]?.defaultProjectPrompts ??
    settings.defaultProjectPrompts ??
    NO_PROMPT_ACTIONS
  );
}

export function resolveProjectActions(
  settings: ProjectScriptSettings & Pick<ServerSettings, "defaultProjectPrompts">,
  project: Parameters<typeof resolveProjectScripts>[1],
): readonly ProjectAction[] {
  const scripts = resolveProjectScripts(settings, project);
  const prompts = resolveProjectPromptActions(settings, project.id);
  return prompts.length > 0 ? [...scripts, ...prompts] : scripts;
}

export function projectPromptDraftInsertion(
  action: ProjectPromptAction,
  draftText: string,
  hasNonTextContent: boolean,
): { readonly text: string; readonly send: boolean } {
  const hasText = draftText.trim().length > 0;
  const separator =
    !hasText || draftText.endsWith("\n\n") ? "" : draftText.endsWith("\n") ? "\n" : "\n\n";
  return {
    text: separator + action.prompt,
    send: !action.insertOnly && !hasText && !hasNonTextContent,
  };
}

interface ProjectScriptRuntimeEnvInput {
  project: {
    cwd: string;
  };
  worktreePath?: string | null;
  extraEnv?: Record<string, string>;
}

export function projectScriptCwd(input: {
  project: {
    cwd: string;
  };
  worktreePath?: string | null;
}): string {
  return input.worktreePath ?? input.project.cwd;
}

export function projectScriptRuntimeEnv(
  input: ProjectScriptRuntimeEnvInput,
): Record<string, string> {
  const env: Record<string, string> = {
    T3CODE_PROJECT_ROOT: input.project.cwd,
  };
  if (input.worktreePath) {
    env.T3CODE_WORKTREE_PATH = input.worktreePath;
  }
  if (input.extraEnv) {
    return { ...env, ...input.extraEnv };
  }
  return env;
}

export function setupProjectScript(scripts: readonly ProjectScript[]): ProjectScript | null {
  return scripts.find((script) => script.runOnWorktreeCreate) ?? null;
}

export function settleProjectScript(scripts: readonly ProjectScript[]): ProjectScript | null {
  return scripts.find((script) => script.runOnSettle === true) ?? null;
}

/**
 * Leading spaces omit scripts from Bash history with ignorespace/ignoreboth,
 * zsh with HIST_IGNORE_SPACE, and fish. Only the first line is prefixed, so later
 * entries from multiline input may still enter history. PowerShell/PSReadLine history is not suppressed.
 */
export function projectScriptTerminalInput(command: string): string {
  return ` ${command}\r`;
}
