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

import { managedRuntimeModeDenial } from "./contractLabels.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";

/** An environment, or a project's checkout on one, that a settings page reads and writes. */
export interface SettingTarget {
  readonly environment: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig: {
      readonly settings: ServerSettings;
      readonly managedPolicy?: ManagedPolicySummary | undefined;
    } | null;
  };
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
}

/** What decides where a settings page may write. */
export interface SettingAccess {
  /** The checkouts of the selected project, or null for All projects. */
  readonly checkouts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly workspaceRoot: string;
  }> | null;
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Dot paths of what `patch` sets, as a policy names them. */
const patchPaths = (patch: object, prefix = ""): string[] =>
  Object.entries(patch).flatMap(([key, value]) =>
    isPlainObject(value) && Object.keys(value).length > 0
      ? patchPaths(value, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );

/** What a control changes: a patch, or the paths of its settings when any value may follow. */
export type SettingChange = ServerSettingsPatch | ReadonlyArray<string>;

const isPaths = (change: SettingChange): change is ReadonlyArray<string> => Array.isArray(change);

/** Why `change` can't go to an environment, or null when it can. */
export function settingBlock(
  environment: {
    readonly environmentId: EnvironmentId;
    readonly serverConfig: { readonly managedPolicy?: ManagedPolicySummary | undefined } | null;
  },
  change: SettingChange,
  canWrite: SettingAccess["canWrite"],
  resolve: M,
): string | null {
  const policy = environment.serverConfig?.managedPolicy;
  const named = isPaths(change) ? change : patchPaths(change);
  // Once an environment saved its cleanup rules as `worktreeCleanup`, a rule changes both.
  const paths = named.some((path) => path.startsWith("storageCleanup.worktree"))
    ? [...named, "worktreeCleanup"]
    : named;
  if (policy !== undefined && paths.some((path) => isManagedSettingPath(policy, path))) {
    return resolve(msg`Managed by ${{ organization: policy.organization }}.`);
  }
  // The server accepts a mode above its ceiling and lowers it, so the save would look lost.
  const mode = isPaths(change) ? undefined : change.defaultRuntimeMode;
  const denial = mode === undefined ? undefined : managedRuntimeModeDenial(policy, mode, resolve);
  return (
    denial ??
    (canWrite(environment.environmentId) ? null : resolve(msg("You don't have permission")))
  );
}

/** Why a target can't take `change`, or null when it can. */
function blockedReason(
  { environment }: SettingTarget,
  change: SettingChange,
  access: SettingAccess,
  resolve: M,
): string | null {
  const keys = isPaths(change) ? change : Object.keys(change);
  return access.checkouts !== null &&
    keys.some(
      (key) => !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey),
    )
    ? resolve(msg("Select All projects to change"))
    : settingBlock(environment, change, access.canWrite, resolve);
}

/** How a control for `change` stands. It goes to every target that allows it. */
export function settingAvailability<Target extends SettingTarget>(
  targets: ReadonlyArray<Target>,
  change: SettingChange,
  access: SettingAccess,
  resolve: M,
): {
  /** Where a change goes, or every target when it goes nowhere: whose value to show. */
  readonly targets: ReadonlyArray<Target>;
  readonly disabled: boolean;
  /** Why nothing can change, or which environments stay as they are. */
  readonly note: string | undefined;
} {
  const open = targets.filter((target) => blockedReason(target, change, access, resolve) === null);
  const [first] = targets;
  if (first === undefined || open.length === targets.length) {
    return { targets, disabled: first === undefined, note: undefined };
  }
  if (open.length === 0) {
    return { targets, disabled: true, note: blockedReason(first, change, access, resolve) ?? "" };
  }
  const blocked = new Map(
    targets
      .filter((target) => !open.includes(target))
      .map(({ environment }) => [environment.environmentId, environment.label]),
  );
  return {
    targets: open,
    disabled: false,
    note:
      blocked.size === 1
        ? resolve(msg`Can't change ${{ environment: [...blocked.values()][0] }}`)
        : resolve(msg`Can't change ${{ count: blocked.size }} environments`),
  };
}

/** The environment, with the checkout's folder where the project has several there. */
function targetLabel(
  target: SettingTarget,
  targets: ReadonlyArray<SettingTarget>,
  checkouts: SettingAccess["checkouts"],
): string {
  const { environmentId, label } = target.environment;
  if (targets.filter(({ environment }) => environment.environmentId === environmentId).length < 2) {
    return label;
  }
  const root = checkouts?.find(
    (checkout) => checkout.environmentId === environmentId && checkout.id === target.projectId,
  )?.workspaceRoot;
  const folder = root?.split(/[\\/]/).findLast((part) => part !== "");
  return folder === undefined ? label : `${folder} · ${label}`;
}

/** One setting on every target of a page, for the shared switch row. */
export const settingSwitchTargets = <Target extends SettingTarget>(
  targets: ReadonlyArray<Target>,
  change: SettingChange,
  isOn: (settings: ServerSettings) => boolean,
  access: SettingAccess,
  resolve: M,
  /** Why a target can't turn it on although the setting can change, such as by its policy. */
  denied?: (target: Target) => string | undefined,
): ReadonlyArray<SwitchTarget<{ readonly label: string }>> =>
  targets.map((target) => {
    const blocked = blockedReason(target, change, access, resolve);
    return {
      environment: { label: targetLabel(target, targets, access.checkouts) },
      on: isOn(target.settings),
      blocked: { on: blocked ?? denied?.(target) ?? null, off: blocked },
    };
  });

/** "On devbox", or "On 5 environments". */
function environmentsScope(environments: ReadonlyArray<SettingTarget["environment"]>) {
  const labels = new Map(environments.map(({ environmentId, label }) => [environmentId, label]));
  return labels.size === 1
    ? msg`On ${{ environment: [...labels.values()][0]! }}`
    : msg`On ${{ count: labels.size }} environments`;
}

/** The values of one setting on the targets a change goes to, and where each is set. */
export function settingInUse<T extends string | number | null>(
  targets: ReadonlyArray<SettingTarget>,
  read: (settings: ServerSettings) => T,
): {
  readonly values: ReadonlyArray<T>;
  /** The value all of them have, or undefined while they differ. */
  readonly shared: T | undefined;
  /** Where `value` is set, for its line in a menu. Undefined unless the targets differ. */
  readonly setOn: (value: T) => string | Msg | undefined;
} {
  const values = [...new Set(targets.map(({ settings }) => read(settings)))];
  const mixed = values.length > 1;
  return {
    values,
    shared: mixed ? undefined : values[0],
    setOn: (value) =>
      mixed && values.includes(value)
        ? environmentsScope(
            targets.flatMap(({ environment, settings }) =>
              read(settings) === value ? environment : [],
            ),
          )
        : undefined,
  };
}

/** The day counts of auto-settling inactive threads, on the targets a change goes to. */
export function autoSettleDays(targets: ReadonlyArray<SettingTarget>): {
  /** The first count in use, so turning it on for the rest keeps what is already set. */
  readonly days: number;
  /** Every count in use, lowest first, and where it is set. */
  readonly inUse: ReadonlyArray<{ readonly count: number; readonly setOn: string | Msg }>;
  readonly onEverywhere: boolean;
} {
  const counts = targets.flatMap(({ settings }) => settings.sidebarAutoSettleAfterDays ?? []);
  return {
    days: counts[0] ?? DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7,
    inUse: [...new Set(counts)]
      .sort((left, right) => left - right)
      .map((count) => ({
        count,
        setOn: environmentsScope(
          targets.flatMap(({ environment, settings }) =>
            settings.sidebarAutoSettleAfterDays === count ? environment : [],
          ),
        ),
      })),
    onEverywhere: counts.length === targets.length,
  };
}
