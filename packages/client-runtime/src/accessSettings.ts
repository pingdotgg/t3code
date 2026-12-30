import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  allowsPreviewTunnel,
  isManagedSettingPath,
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type Msg } from "gt-i18n";

import type { AccessEnvironment } from "./accessMatrix.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import {
  type EnvironmentWriteOutcome,
  type RefusedWrite,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";
import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./state/runtime.ts";

export type AccessSettingId = "preview";

/** The switches of Sharing & access in their order, with one line that says what each is for. */
export const ACCESS_SETTINGS: ReadonlyArray<{
  readonly id: AccessSettingId;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    id: "preview",
    label: msg("Preview tunnel"),
    description: msg("Open local servers elsewhere"),
  },
];

/** What the access settings of one environment are read from. */
export interface AccessSettingsEnvironment {
  readonly environment: AccessEnvironment;
  readonly config: EnvironmentPresentation["serverConfig"];
  /** Values picked here that the environment hasn't reported back yet. */
  readonly pending?: ReadonlyMap<
    AccessSettingId,
    { readonly on: boolean; readonly saving: boolean }
  >;
}

/**
 * A switch's new value, shown from the tap on. Once saved it applies only while the environment
 * still reports `settledOver`, the state from before, so the row changes once and not twice.
 */
interface PendingAccessChange {
  readonly save: object;
  readonly id: AccessSettingId;
  readonly environmentId: EnvironmentId;
  readonly on: boolean;
  readonly settledOver?: unknown;
}

const pendingAccessChangesAtom = Atom.make<ReadonlyArray<PendingAccessChange>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("access-settings:pending"),
);

/** What a switch is read from, by identity: it is replaced when the environment reports again. */
const settingSource = ({ config }: AccessSettingsEnvironment): unknown => config?.settings ?? null;

function withPendingChanges(
  entry: AccessSettingsEnvironment,
  changes: ReadonlyArray<PendingAccessChange>,
): AccessSettingsEnvironment {
  const pending = changes.flatMap((change) =>
    change.environmentId === entry.environment.environmentId &&
    (!("settledOver" in change) || change.settledOver === settingSource(entry))
      ? [[change.id, { on: change.on, saving: !("settledOver" in change) }] as const]
      : [],
  );
  return pending.length === 0 ? entry : { ...entry, pending: new Map(pending) };
}

export function createAccessSettingsAtom(input: {
  readonly accessEnvironmentsAtom: Atom.Atom<ReadonlyArray<AccessEnvironment>>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
}): Atom.Atom<ReadonlyArray<AccessSettingsEnvironment>> {
  return Atom.make((get) => {
    const changes = get(pendingAccessChangesAtom);
    return get(input.accessEnvironmentsAtom).flatMap((environment): AccessSettingsEnvironment[] => {
      const presentation = get(input.presentationsAtom).get(environment.environmentId);
      if (!environment.online || presentation === undefined) return [];
      return [withPendingChanges({ environment, config: presentation.serverConfig }, changes)];
    });
  }).pipe(Atom.withLabel("access-settings"));
}

const policyLock = (
  policy: ManagedPolicySummary | undefined,
  capability: Parameters<typeof managedCapabilityDenial>[1],
  setting?: keyof ServerSettingsPatch,
): string | Msg | null =>
  policy !== undefined &&
  (managedCapabilityDenial(policy, capability) !== undefined ||
    (setting !== undefined && isManagedSettingPath(policy, setting)))
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;

const NOT_YOURS = msg("You don't have permission");

/**
 * An environment's value for a switch, or null where the switch means nothing: an older server
 * without the setting.
 */
export function accessSettingTarget(
  id: AccessSettingId,
  input: AccessSettingsEnvironment,
): SwitchTarget<AccessEnvironment> | null {
  const target = reportedTarget(input);
  const picked = input.pending?.get(id);
  return target === null || picked === undefined ? target : { ...target, on: picked.on };
}

export const isAccessSettingSaving = (
  id: AccessSettingId,
  settings: ReadonlyArray<AccessSettingsEnvironment>,
): boolean => settings.some(({ pending }) => pending?.get(id)?.saving === true);

function reportedTarget({
  environment,
  config,
}: AccessSettingsEnvironment): SwitchTarget<AccessEnvironment> | null {
  if (config?.environment.capabilities.previewTunnelSetting !== true) return null;
  const blocked =
    policyLock(config.managedPolicy, "previewTunnel", "enablePreviewTunnel") ??
    (environment.canWrite ? null : NOT_YOURS);
  return {
    environment,
    on: allowsPreviewTunnel(config),
    blocked: { on: blocked, off: blocked },
  };
}

/** Whether a switch has something to show. */
export const isAccessSettingShown = (
  id: AccessSettingId,
  settings: ReadonlyArray<AccessSettingsEnvironment>,
): boolean => settings.some((entry) => accessSettingTarget(id, entry) !== null);

const quiet = { reportFailure: false } as const;

/** The writes behind the switches, each for one environment. */
export function createAccessSettingWriter(app: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly settingsAtom: Atom.Atom<ReadonlyArray<AccessSettingsEnvironment>>;
  readonly updateSettings: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch: ServerSettingsPatch };
    },
    unknown,
    unknown
  >;
}) {
  const { registry } = app;
  const read = (environmentId: EnvironmentId) =>
    registry
      .get(app.settingsAtom)
      .find(({ environment }) => environment.environmentId === environmentId);
  const write = async (
    id: AccessSettingId,
    { environmentId, label }: Pick<AccessEnvironment, "environmentId" | "label">,
    on: boolean,
  ): Promise<AtomCommandResult<unknown, unknown> | RefusedWrite> => {
    const current = read(environmentId);
    if (current === undefined) return { refused: msg`${{ environment: label }} isn't connected.` };
    const target = accessSettingTarget(id, current);
    const blocked = on ? target?.blocked.on : target?.blocked.off;
    if (blocked != null) return { refused: blocked };
    return runAtomCommand(
      registry,
      app.updateSettings,
      { environmentId, input: { patch: { enablePreviewTunnel: on } } },
      quiet,
    );
  };
  /** Shows the new value at once, saves it, and settles all environments in one step. */
  const save = async (
    id: AccessSettingId,
    environments: ReadonlyArray<AccessEnvironment>,
    on: boolean,
  ): Promise<EnvironmentWriteOutcome<AccessEnvironment>> => {
    const key = {};
    const ids = new Set(environments.map(({ environmentId }) => environmentId));
    registry.update(pendingAccessChangesAtom, (changes) => [
      ...changes.filter((change) => change.id !== id || !ids.has(change.environmentId)),
      ...[...ids].map((environmentId) => ({ save: key, id, environmentId, on })),
    ]);
    // One that reported the new value meanwhile is done: what it reports after that is newer.
    const reported = new Set<EnvironmentId>();
    const release = registry.subscribe(app.settingsAtom, (entries) => {
      for (const entry of entries) {
        if (reportedTarget(entry)?.on === on) reported.add(entry.environment.environmentId);
      }
    });
    let saved: ReadonlyArray<AccessEnvironment> = [];
    try {
      const outcome = await writeToEnvironments(environments, (environment) =>
        write(id, environment, on),
      );
      ({ saved } = outcome);
      return outcome;
    } finally {
      release();
      registry.update(pendingAccessChangesAtom, (changes) =>
        changes.flatMap((change) => {
          if (change.save !== key) return [change];
          const entry = read(change.environmentId);
          return entry === undefined ||
            reported.has(change.environmentId) ||
            !saved.some(({ environmentId }) => environmentId === change.environmentId) ||
            reportedTarget(entry)?.on === on
            ? []
            : [{ ...change, settledOver: settingSource(entry) }];
        }),
      );
    }
  };
  return { save };
}
