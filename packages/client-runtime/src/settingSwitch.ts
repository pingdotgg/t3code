import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  DEFAULT_SERVER_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { type M, msg, type Msg } from "gt-i18n";

import { type ScopedSwitch, scopedSwitch } from "./scopedSwitch.ts";

/** An environment, or a project's checkout on one, that a settings page reads and writes. */
export interface SettingTarget {
  readonly environment: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig: { readonly managedPolicy?: ManagedPolicySummary | undefined };
  };
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
}

/** The checkouts of the selected project, or null for All projects. */
export type SettingCheckouts = ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly workspaceRoot: string;
}> | null;

/** The environment, with the checkout's folder where the project has several there. */
function targetLabel(
  target: SettingTarget,
  targets: ReadonlyArray<SettingTarget>,
  checkouts: SettingCheckouts,
): string {
  const { environmentId, label } = target.environment;
  const shared = targets.filter(({ environment }) => environment.environmentId === environmentId);
  if (shared.length < 2) return label;
  const root = checkouts?.find(
    (checkout) => checkout.environmentId === environmentId && checkout.id === target.projectId,
  )?.workspaceRoot;
  const folder = root?.split(/[\\/]/).findLast((part) => part !== "");
  return folder === undefined ? label : `${folder} · ${label}`;
}

/**
 * Why a page can't change `key`, or null. A page saves to all of its targets at once, so one that
 * refuses the change holds it back for all.
 */
export function settingBlockedReason(
  targets: ReadonlyArray<SettingTarget>,
  key: keyof ServerSettings,
  input: {
    readonly projectSelected: boolean;
    readonly canWrite: (environmentId: EnvironmentId) => boolean;
  },
): string | Msg | null {
  if (
    input.projectSelected &&
    !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey)
  ) {
    return msg("Select All projects to change");
  }
  const policy = targets
    .map(({ environment }) => environment.serverConfig.managedPolicy)
    .find((candidate) => isManagedSettingPath(candidate, key));
  if (policy !== undefined) return msg`Managed by ${{ organization: policy.organization }}.`;
  const readOnly = targets.filter(({ environment }) => !input.canWrite(environment.environmentId));
  if (readOnly.length === 0) return null;
  return readOnly.length === targets.length
    ? msg("You don't have permission")
    : msg`Can't change ${{ environment: readOnly[0]!.environment.label }}`;
}

/** One switch for a setting on every target of a settings page. */
export function settingSwitch(
  targets: ReadonlyArray<SettingTarget>,
  on: (settings: ServerSettings) => boolean,
  blocked: string | Msg | null,
  checkouts: SettingCheckouts,
  resolve: M,
): ScopedSwitch {
  return scopedSwitch(
    targets.map((target) => ({
      environment: { label: targetLabel(target, targets, checkouts) },
      on: on(target.settings),
      blocked: { on: blocked, off: blocked },
    })),
    resolve,
  );
}

/** The day count of auto-settling inactive threads, and which targets use another one. */
export function autoSettleDays(
  targets: ReadonlyArray<SettingTarget>,
  checkouts: SettingCheckouts,
): {
  /** The first count in use, so turning it on for the rest keeps what is already set. */
  readonly days: number;
  readonly onEverywhere: boolean;
  readonly differing: ReadonlyArray<string>;
} {
  const counts = targets.map(({ settings }) => settings.sidebarAutoSettleAfterDays);
  const days =
    counts.find((count) => count !== null) ??
    DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ??
    7;
  return {
    days,
    onEverywhere: counts.length > 0 && counts.every((count) => count !== null),
    differing: targets
      .filter((_, index) => counts[index] !== null && counts[index] !== days)
      .map((target) => targetLabel(target, targets, checkouts)),
  };
}
