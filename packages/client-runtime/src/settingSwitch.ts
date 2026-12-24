import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  DEFAULT_SERVER_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type ServerSettingsPatch,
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

/** What decides where a settings page may write. */
export interface SettingAccess {
  readonly projectSelected: boolean;
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
}

/** Why `key` can't be changed on a target, or null when it can. */
function settingBlockedReason(
  { environment }: SettingTarget,
  key: string,
  access: SettingAccess,
): string | Msg | null {
  if (
    access.projectSelected &&
    !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey)
  ) {
    return msg("Select All projects to change");
  }
  const policy = environment.serverConfig.managedPolicy;
  if (policy !== undefined && isManagedSettingPath(policy, key)) {
    return msg`Managed by ${{ organization: policy.organization }}.`;
  }
  return access.canWrite(environment.environmentId) ? null : msg("You don't have permission");
}

/**
 * Splits a change by environment, each with only the settings that can be changed there. A server
 * refuses a whole write for one locked setting, so those are left out.
 */
export function allowedSettingChanges<Target extends SettingTarget>(
  targets: ReadonlyArray<Target>,
  patch: ServerSettingsPatch,
  access: SettingAccess,
): ReadonlyArray<{ readonly targets: ReadonlyArray<Target>; readonly patch: ServerSettingsPatch }> {
  const groups = new Map<EnvironmentId, Target[]>();
  for (const target of targets) {
    const { environmentId } = target.environment;
    groups.set(environmentId, [...(groups.get(environmentId) ?? []), target]);
  }
  return [...groups.values()].flatMap((group) => {
    const allowed = Object.entries(patch).filter(
      ([key]) => settingBlockedReason(group[0]!, key, access) === null,
    );
    return allowed.length === 0
      ? []
      : [{ targets: group, patch: Object.fromEntries(allowed) as ServerSettingsPatch }];
  });
}

/** One switch for a setting on every target of a settings page. */
export function settingSwitch(
  targets: ReadonlyArray<SettingTarget>,
  key: keyof ServerSettings,
  on: (settings: ServerSettings) => boolean,
  access: SettingAccess,
  checkouts: SettingCheckouts,
  resolve: M,
): ScopedSwitch {
  return scopedSwitch(
    targets.map((target) => {
      const blocked = settingBlockedReason(target, key, access);
      return {
        environment: { label: targetLabel(target, targets, checkouts) },
        on: on(target.settings),
        blocked: { on: blocked, off: blocked },
      };
    }),
    resolve,
  );
}

/**
 * The day counts of auto-settling inactive threads. Like the switch above them, they leave out
 * targets that can't be changed while others can.
 */
export function autoSettleDays(
  targets: ReadonlyArray<SettingTarget>,
  access: SettingAccess,
): {
  /** The first count in use, so turning it on for the rest keeps what is already set. */
  readonly days: number;
  /** Every count in use, lowest first. */
  readonly inUse: ReadonlyArray<number>;
  readonly onEverywhere: boolean;
  readonly disabled: boolean;
} {
  const changeable = targets.filter(
    (target) => settingBlockedReason(target, "sidebarAutoSettleAfterDays", access) === null,
  );
  const shown = changeable.length > 0 ? changeable : targets;
  const counts = shown.flatMap(({ settings }) => settings.sidebarAutoSettleAfterDays ?? []);
  return {
    days: counts[0] ?? DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7,
    inUse: [...new Set(counts)].sort((left, right) => left - right),
    onEverywhere: shown.length > 0 && counts.length === shown.length,
    disabled: changeable.length === 0,
  };
}
