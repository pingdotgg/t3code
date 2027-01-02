import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerSettings,
  StorageCleanupReport,
  WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg, part, plural } from "gt-i18n";

import { toAsciiDecimal } from "./asciiDigits.ts";
import { formatRelativeTimeLabel } from "./relativeTime.ts";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "./state/runtime.ts";
import {
  applyPendingScopedWrites,
  pendingScopedWritesAtom,
  type ScopedSettingsWriter,
} from "./state/scopedSettingsWriter.ts";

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

type Environment = Parameters<ScopedSettingsWriter>[0][number];

/**
 * Whether a run would still use the rules `environment` showed when it was confirmed, once every
 * save to it has ended. A save that failed or another client can have changed them since.
 */
export async function storageCleanupRulesHold(
  registry: AtomRegistry.AtomRegistry,
  environment: Environment,
  readSettings: (environmentId: EnvironmentId) => ServerSettings | null,
): Promise<boolean> {
  const { environmentId, serverConfig } = environment;
  const saving = () =>
    registry
      .get(pendingScopedWritesAtom)
      .some((write) => write.environmentId === environmentId && write.settledOver === undefined);
  if (saving()) {
    await new Promise<void>((resolve) => {
      const stop = registry.subscribe(pendingScopedWritesAtom, () => {
        if (saving()) return;
        stop();
        resolve();
      });
    });
  }
  const settings = readSettings(environmentId);
  if (serverConfig === null || settings === null) return false;
  const now = applyPendingScopedWrites(
    [{ ...environment, serverConfig: { ...serverConfig, settings } }],
    registry.get(pendingScopedWritesAtom),
  )[0]?.serverConfig?.settings;
  return now !== undefined && Equal.equals(cleanupRules(now), cleanupRules(serverConfig.settings));
}

const cleanupRules = (settings: ServerSettings) => ({
  storage: settings.storageCleanup,
  worktrees: resolveWorktreeCleanup(settings, null),
  projects: Object.fromEntries(
    Object.entries(settings.projectSettingsOverrides).flatMap(([id, { worktreeCleanup }]) =>
      worktreeCleanup == null ? [] : [[id, worktreeCleanup]],
    ),
  ),
});

export type StorageRetentionKey = "browserArtifactsAfterDays" | "logsAfterDays";

export const STORAGE_RETENTION_TITLES: Record<StorageRetentionKey, string> = {
  browserArtifactsAfterDays: msg("Browser artifacts"),
  logsAfterDays: msg("Rotated logs"),
};

/** Off, the usual ages and the ones in use. */
export function storageRetentionAges(
  inUse: ReadonlyArray<number | null>,
): ReadonlyArray<number | null> {
  const days = new Set([7, 14, 30, 90, ...inUse.filter((age) => age !== null)]);
  return [null, ...[...days].sort((left, right) => left - right)];
}

const MAX_STORAGE_RETENTION_DAYS = 3650;

/** A typed age as whole days in the accepted range, or null when it isn't a number. */
export function parseStorageRetentionDays(text: string): number | null {
  const days = Number(toAsciiDecimal(text));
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
    ? resolve(
        msg`${plural(
          { failed: report.counts.failed },
          {
            one: part`${{ failed: report.counts.failed }} failed`,
            other: part`${{ failed: report.counts.failed }} failed`,
          },
        )}`,
      )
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
      ? resolve(
          msg`${plural({ removed }, { one: part`${{ removed }} removed`, other: part`${{ removed }} removed` })}, ${plural({ kept }, { one: part`${{ kept }} kept`, other: part`${{ kept }} kept` })}, ${plural({ failed }, { one: part`${{ failed }} failed`, other: part`${{ failed }} failed` })}`,
        )
      : resolve(
          msg`${plural({ removed }, { one: part`${{ removed }} removed`, other: part`${{ removed }} removed` })}, ${plural({ kept }, { one: part`${{ kept }} kept`, other: part`${{ kept }} kept` })}`,
        );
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

/** What to ask before a new age deletes files an environment would have kept, or null. */
export function storageRetentionConfirmation(
  targets: ReadonlyArray<{
    readonly environment: { readonly label: string };
    readonly settings: ServerSettings;
  }>,
  setting: StorageRetentionKey,
  days: number | null,
  resolve: M,
) {
  if (days === null) return null;
  const environments = targets.flatMap(({ environment, settings }) => {
    const current = settings.storageCleanup[setting];
    return current === null || current > days ? [environment.label] : [];
  });
  if (environments.length === 0) return null;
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
