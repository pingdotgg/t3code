import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { type M, msg, type Msg } from "gt-i18n";

import type { EnvironmentServerConfig } from "./connection/presentation.ts";
import type { MatrixEnvironment } from "./environmentMatrix.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";

/** An environment, or a project's checkout on one, that a settings page reads and writes. */
export interface SettingTarget {
  readonly environment: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig: EnvironmentServerConfig;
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

/** Why one of `keys` can't be changed on a target, or null when all can. */
function blockedReason(
  { environment }: SettingTarget,
  keys: ReadonlyArray<string>,
  access: SettingAccess,
): string | Msg | null {
  if (
    access.checkouts !== null &&
    keys.some(
      (key) => !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey),
    )
  ) {
    return msg("Select All projects to change");
  }
  const policy = environment.serverConfig.managedPolicy;
  if (policy !== undefined && keys.some((key) => isManagedSettingPath(policy, key))) {
    return msg`Managed by ${{ organization: policy.organization }}.`;
  }
  return access.canWrite(environment.environmentId) ? null : msg("You don't have permission");
}

/** How a control for `keys` stands. A change goes to every target that allows it. */
export function settingAvailability<Target extends SettingTarget>(
  targets: ReadonlyArray<Target>,
  keys: ReadonlyArray<string>,
  access: SettingAccess,
  resolve: M,
): {
  /** Where a change goes, or every target when it goes nowhere: whose value to show. */
  readonly targets: ReadonlyArray<Target>;
  readonly disabled: boolean;
  /** Why nothing can change, or which environments stay as they are. */
  readonly note: string | undefined;
} {
  const open = targets.filter((target) => blockedReason(target, keys, access) === null);
  const [first] = targets;
  if (first === undefined || open.length === targets.length) {
    return { targets, disabled: first === undefined, note: undefined };
  }
  if (open.length === 0) {
    return { targets, disabled: true, note: resolve(blockedReason(first, keys, access) ?? "") };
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
export const settingSwitchTargets = (
  targets: ReadonlyArray<SettingTarget>,
  key: keyof ServerSettings,
  isOn: (settings: ServerSettings) => boolean,
  access: SettingAccess,
): ReadonlyArray<SwitchTarget<MatrixEnvironment>> =>
  targets.map((target) => {
    const { environment, settings } = target;
    const blocked = blockedReason(target, [key], access);
    return {
      environment: {
        environmentId: environment.environmentId,
        label: targetLabel(target, targets, access.checkouts),
        machine: resolveEnvironmentMachineKind(environment.serverConfig),
        online: true,
      },
      on: isOn(settings),
      blocked: { on: blocked, off: blocked },
    };
  });
