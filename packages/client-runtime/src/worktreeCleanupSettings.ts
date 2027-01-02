import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type {
  ServerSettings,
  ServerSettingsPatch,
  WorktreeCleanup,
  WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import {
  type ProjectSettingSources,
  resolveWorktreeCleanup,
} from "@t3tools/shared/projectSettings";
import { msg, type Msg, part, plural } from "gt-i18n";

import { toAsciiDigits } from "./asciiDigits.ts";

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

const AGE_RULES = {
  worktreeAfterDays: { minimum: 1, choices: [3, 7, 14, 30, 90] },
  worktreeSettledAfterDays: { minimum: 0, choices: [0, 3, 7, 14, 30] },
} as const;
const MAXIMUM_AGE_DAYS = 3650;

/** Off, the usual ages, and the saved one when it is another. */
export function worktreeCleanupAges(
  rule: WorktreeCleanupAgeRule,
  saved: number | null,
): ReadonlyArray<number | null> {
  const days = new Set<number>(AGE_RULES[rule].choices);
  if (saved !== null) days.add(saved);
  return [null, ...[...days].sort((left, right) => left - right)];
}

export function worktreeCleanupAgeLabel(days: number | null): string | Msg {
  if (days === null) return msg({ context: "cleanup rule state" })`Off`;
  if (days === 0) return msg("Right away");
  return msg`${plural(
    { count: days },
    {
      one: part`After ${{ count: days }} day`,
      other: part`After ${{ count: days }} days`,
    },
  )}`;
}

/** The age someone typed, or null when it is not a number of days. */
export function parseWorktreeCleanupAge(rule: WorktreeCleanupAgeRule, text: string): number | null {
  const days = toAsciiDigits(text.trim());
  if (!/^\d+$/.test(days)) return null;
  return Math.min(MAXIMUM_AGE_DAYS, Math.max(AGE_RULES[rule].minimum, Number(days)));
}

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

/** What the cleanup rows show for the selected environments or checkouts, or null for none. */
export function describeWorktreeCleanup(
  targets: ReadonlyArray<{
    readonly projectId: ProjectId | null;
    readonly settings: ServerSettings;
    readonly sources: Pick<ProjectSettingSources, "worktreeCleanup">;
    readonly capabilities: ExecutionEnvironmentCapabilities;
  }>,
) {
  const first = targets[0];
  if (first === undefined) return null;
  const modeOf = ({ settings, sources }: (typeof targets)[number]): "inherit" | "off" | "custom" =>
    sources.worktreeCleanup === "project"
      ? (settings.worktreeCleanup?.mode ?? "inherit")
      : "inherit";
  const every = (capability: keyof ExecutionEnvironmentCapabilities) =>
    targets.every(({ capabilities }) => capabilities[capability] === true);
  const mode = modeOf(first);
  return {
    supported: every(first.projectId === null ? "storageCleanup" : "projectWorktreeCleanup"),
    offersSettled: every("settledWorktreeCleanup"),
    offersKeepWhen: every("storageCleanupRun"),
    /** Whether the selected project has rules of its own; null when its checkouts differ. */
    projectMode: targets.every((target) => modeOf(target) === mode) ? mode : null,
  };
}

/** One rule on the targets a change to it goes to, or undefined when they differ. */
export function sharedWorktreeCleanupRule<Rule extends keyof WorktreeCleanupRules>(
  targets: ReadonlyArray<{ readonly settings: ServerSettings }>,
  rule: Rule,
): WorktreeCleanupRules[Rule] | undefined {
  const [first, ...others] = targets.map(
    ({ settings }) => resolveWorktreeCleanup(settings, null)[rule],
  );
  return others.every((other) => other === first) ? first : undefined;
}
