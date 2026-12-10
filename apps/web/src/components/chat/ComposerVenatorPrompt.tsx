import { useActiveThemeId } from "../../hooks/useTheme";
import {
  formatVenatorPromptPath,
  VENATOR_BADGE_LABEL,
  VENATOR_PROMPT_CHEVRON,
  VENATOR_THEME_ID,
} from "./composerVenatorPrompt.logic";

export function ComposerVenatorPrompt({
  workspaceRoot,
}: {
  readonly workspaceRoot: string | null | undefined;
}) {
  const activeThemeId = useActiveThemeId();
  if (activeThemeId !== VENATOR_THEME_ID) {
    return null;
  }

  const pathLabel = formatVenatorPromptPath(workspaceRoot);

  return (
    <div
      aria-hidden="true"
      data-venator-composer-prompt="true"
      className="pointer-events-none mb-1.5 flex min-w-0 max-w-full select-none items-center gap-1.5 overflow-hidden font-mono text-xs leading-tight"
    >
      <span
        data-venator-composer-badge="true"
        className="shrink-0 rounded border border-primary/40 bg-primary/15 px-1.5 py-0.5 text-3xs font-semibold tracking-wider text-primary"
      >
        {VENATOR_BADGE_LABEL}
      </span>
      <span data-venator-composer-path="true" className="min-w-0 truncate text-muted-foreground">
        {pathLabel}
      </span>
      <span data-venator-composer-chevron="true" className="shrink-0 text-primary">
        {VENATOR_PROMPT_CHEVRON}
      </span>
    </div>
  );
}
