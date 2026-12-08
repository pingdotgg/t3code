import type { ProjectId, ProjectScript, ServerSettings } from "@t3tools/contracts";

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
export function projectScriptTerminalInput(
  command: string,
  options?: { readonly closeOnSuccess?: boolean | undefined },
): string {
  return ` ${options?.closeOnSuccess ? closeOnSuccessCommand(command) : command}\r`;
}

/** True when the line has a `#` comment outside quotes, or a quote that never closes. */
function hasCommentOrOpenQuote(line: string): boolean {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote === "'") {
      if (char === "'") quote = null;
    } else if (char === "\\") {
      index += 1;
    } else if (quote === '"') {
      if (char === '"') quote = null;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return true;
    }
  }
  return quote !== null;
}

/**
 * The shell exiting ends the session, and clients close a terminal whose shell exits.
 * A trailing `;` would leave `; && exit`, which shells reject. Commands with a comment
 * (it would swallow the exit) or an open quote, multiline ones (a heredoc delimiter must
 * stay alone), and ones ending in a backslash escape or a background `&` stay open.
 */
function closeOnSuccessCommand(command: string): string {
  const trimmed = command.replace(/[\s;]+$/, "");
  return /[\r\n]|[\\&]$/.test(trimmed) || hasCommentOrOpenQuote(trimmed)
    ? command
    : `${trimmed} && exit`;
}

/** Applies {@link closeOnSuccessCommand} to one typed line that ends in Enter. */
export function closeOnSuccessTerminalInput(data: string): string {
  return data.endsWith("\r") ? `${closeOnSuccessCommand(data.slice(0, -1))}\r` : data;
}

// Windows PowerShell 5.1, cmd, and nushell reject `&&`.
export function shellAcceptsAndList(shell: string): boolean {
  const name = (shell.split(/[/\\]/).at(-1) ?? shell).toLowerCase().replace(/\.exe$/, "");
  return name !== "cmd" && name !== "nu" && name !== "powershell";
}
