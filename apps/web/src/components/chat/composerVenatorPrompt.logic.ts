export const VENATOR_THEME_ID = "venator" as const;
export const VENATOR_BADGE_LABEL = "VENATOR" as const;
export const VENATOR_PROMPT_CHEVRON = "❯" as const;

export function deriveVenatorWorkspaceFolder(
  workspaceRoot: string | null | undefined,
): string | null {
  if (typeof workspaceRoot !== "string") return null;
  const trimmed = workspaceRoot.trim().replace(/[\\/]+$/g, "");
  if (trimmed.length === 0 || trimmed === "~") return null;
  // Windows drive root such as "C:" after stripping trailing slashes.
  if (/^[a-zA-Z]:$/.test(trimmed)) return null;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const basename = parts.at(-1)?.trim() ?? "";
  if (basename.length === 0 || basename === "~" || /^[a-zA-Z]:$/.test(basename)) return null;
  return basename;
}

export function formatVenatorPromptPath(workspaceRoot: string | null | undefined): string {
  const folder = deriveVenatorWorkspaceFolder(workspaceRoot);
  return folder ? `~/${folder}` : "~";
}
