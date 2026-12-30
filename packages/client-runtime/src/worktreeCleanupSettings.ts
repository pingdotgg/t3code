import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerSettings,
  ServerSettingsPatch,
  WorktreeCleanup,
  WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { msg } from "gt-i18n";

/** What cleanup leaves alone. */
export const WORKTREE_KEEP_WHEN: Readonly<
  Record<
    WorktreeCleanupRules["worktreeKeepWhen"],
    { readonly label: string; readonly description: string }
  >
> = {
  "any-local-files": {
    label: msg("Any local files"),
    description: msg("Includes ignored files, except node_modules."),
  },
  "uncommitted-changes": {
    label: msg("Uncommitted changes"),
    description: msg("Keeps edits and untracked files. Deletes ignored files, including .env."),
  },
  "tracked-changes": {
    label: msg("Edited tracked files"),
    description: msg("Deletes untracked and ignored files, including .env."),
  },
};

export type WorktreeCleanupAgeRule = "worktreeAfterDays" | "worktreeSettledAfterDays";

/**
 * An environment that saved its rules as `worktreeCleanup` reads them only from there. It fills in
 * the rules a patch leaves out from its own, so only an edit to switched-off cleanup sends them all.
 */
export function environmentWorktreeCleanupPatch(
  settings: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const rules = Object.fromEntries(
    Object.entries(patch.storageCleanup ?? {}).filter(([key]) => key.startsWith("worktree")),
  );
  if (settings.worktreeCleanup == null || Object.keys(rules).length === 0) return patch;
  return {
    ...patch,
    worktreeCleanup: {
      mode: "custom",
      rules:
        settings.worktreeCleanup.mode === "custom"
          ? rules
          : { ...resolveWorktreeCleanup(settings, null), ...rules },
    },
  };
}

/** A project's override holds every rule, so an edit to one starts from those in effect. */
export function projectWorktreeCleanupOverride(
  settings: ServerSettings,
  projectId: ProjectId,
  cleanup: NonNullable<ServerSettingsPatch["worktreeCleanup"]>,
): NonNullable<WorktreeCleanup> {
  return cleanup.mode === "custom"
    ? {
        mode: "custom",
        rules: { ...resolveWorktreeCleanup(settings, projectId), ...cleanup.rules },
      }
    : { mode: "off" };
}
