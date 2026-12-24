import type {
  ServerSettings,
  StorageCleanupReport,
  WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { type M, msg, part, plural } from "gt-i18n";

import { formatRelativeTimeLabel } from "./relativeTime.ts";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "./state/runtime.ts";

const hasWorktreeRules = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

/** Whether a cleanup run has anything to do on this server. */
export function hasStorageCleanupRules(settings: ServerSettings): boolean {
  return (
    settings.storageCleanup.browserArtifactsAfterDays !== null ||
    settings.storageCleanup.logsAfterDays !== null ||
    hasWorktreeRules(resolveWorktreeCleanup(settings, null)) ||
    Object.values(settings.projectSettingsOverrides).some(
      (override) =>
        override.worktreeCleanup?.mode === "custom" &&
        hasWorktreeRules(override.worktreeCleanup.rules),
    )
  );
}

/** The ages the mobile menus offer; "Other" takes any the server accepts. */
export const STORAGE_RETENTION_DAYS = [7, 14, 30, 90] as const;

const MAX_STORAGE_RETENTION_DAYS = 3650;

/** A typed age as whole days in the accepted range, or null when it isn't a number. */
export function parseStorageRetentionDays(text: string): number | null {
  const days = Number(text.trim().replace(",", "."));
  if (text.trim() === "" || !Number.isFinite(days)) return null;
  return Math.min(MAX_STORAGE_RETENTION_DAYS, Math.max(1, Math.round(days)));
}

export function storageRetentionLabel(days: number | null, resolve: M): string {
  return days === null
    ? resolve(msg("Off"))
    : resolve(
        msg`${plural(
          { count: days },
          { one: part`${{ count: days }} day`, other: part`${{ count: days }} days` },
        )}`,
      );
}

/** A server's last run as a row's value: when it ran, or how much it could not remove. */
export function storageCleanupRunLabel(
  report: StorageCleanupReport | null,
  nowMs: number,
  resolve: M,
): string {
  if (report === null) return resolve(msg({ context: "the cleanup has not run" })`Never`);
  return report.counts.failed > 0
    ? resolve(msg`${{ count: report.counts.failed }} failed`)
    : formatRelativeTimeLabel(report.finishedAt, resolve, nowMs);
}

const SHOWN_FAILURES = 3;

/** What tapping the last run shows: when, what it freed, and why the first items stayed. */
export function storageCleanupRunDetails(
  report: StorageCleanupReport,
  nowMs: number,
  resolve: M,
): string {
  const { removed, kept, failed } = report.counts;
  const counts =
    failed > 0
      ? resolve(msg`${{ removed }} removed, ${{ kept }} kept, ${{ failed }} failed`)
      : resolve(msg`${{ removed }} removed, ${{ kept }} kept`);
  const freed = resolve(
    msg`${{ when: formatRelativeTimeLabel(report.finishedAt, resolve, nowMs) }} · ${{ bytes: formatBytes(report.bytesFreed) }} recovered`,
  );
  const reasons = report.entries.flatMap((entry) =>
    entry.outcome === "failed" ? [entry.reason] : [],
  );
  return [`${freed}\n${counts}`, ...new Set(reasons)].slice(0, SHOWN_FAILURES + 1).join("\n\n");
}

/** Asks before a manual run, which covers every cleanup rule, worktrees too. */
export function storageCleanupConfirmation(environments: ReadonlyArray<string>, resolve: M) {
  return {
    title: resolve(msg("Delete now?")),
    message: resolve(
      msg`Everything your cleanup rules match on ${{ environments: environments.join(", ") }} is deleted, including worktrees.`,
    ),
    confirmText: resolve(msg({ context: "verb, runs the cleanup" })`Delete`),
  };
}

/** Whether a new age deletes files an environment would have kept. */
export function storageRetentionDeletesMore(
  current: ReadonlyArray<number | null>,
  next: number | null,
): boolean {
  return next !== null && current.some((days) => days === null || days > next);
}

export function storageRetentionConfirmation(
  days: number,
  environments: ReadonlyArray<string>,
  resolve: M,
) {
  return {
    title: resolve(msg("Delete older files?")),
    message: resolve(
      msg`${plural(
        { count: days },
        {
          one: part`Files older than ${{ count: days }} day are deleted on ${{ environments: environments.join(", ") }}.`,
          other: part`Files older than ${{ count: days }} days are deleted on ${{ environments: environments.join(", ") }}.`,
        },
      )}`,
    ),
    confirmText: resolve(msg({ context: "verb, runs the cleanup" })`Delete`),
  };
}

/** Why a manual run left something behind, or null when it removed all it should. */
export function storageCleanupProblem(
  result: AtomCommandResult<StorageCleanupReport, unknown>,
  resolve: M,
): string | null {
  if (result._tag === "Success") {
    return result.value.entries.find((entry) => entry.outcome === "failed")?.reason ?? null;
  }
  return isAtomCommandInterrupted(result)
    ? resolve(msg("The connection dropped before this finished."))
    : atomCommandFailureMessage(result, resolve);
}
