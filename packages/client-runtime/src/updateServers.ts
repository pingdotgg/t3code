import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { cliReleaseChannelOf, shortReleaseVersion } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { managedNightlyDeniedMessage, managedUpdatesDenial } from "./contractLabels.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { refusedUpdateReason, type ServerUpdateState } from "./state/server.ts";

interface ManagedConfig {
  readonly managedPolicy?: ServerConfig["managedPolicy"];
  readonly refusedUpdates?: NonNullable<ServerConfig["refusedUpdates"]>;
}

export interface UpdatableMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig:
    | ({ readonly environment: ServerConfig["environment"] } & ManagedConfig)
    | null;
  readonly connected: boolean;
  /** Why the connection is down, when it says, in the active language. */
  readonly connectionError?: string | null;
  /** The saved connection is switched off in Settings, so it never connects. */
  readonly turnedOff?: boolean;
  /** The browser loaded this app from this server, so the app moves only when it does. */
  readonly servesThisApp?: boolean;
  readonly canMaintain: boolean;
  readonly updateState: ServerUpdateState;
}

/** One saved environment as `updateServers` reads it. */
export function updatableMachine(
  { entry, connection, serverConfig }: EnvironmentPresentation,
  state: Pick<UpdatableMachine, "canMaintain" | "updateState">,
): UpdatableMachine {
  return {
    environmentId: entry.target.environmentId,
    label: entry.target.label,
    serverConfig,
    connected: entry.enabled && connection.phase === "connected",
    turnedOff: !entry.enabled,
    ...state,
  };
}

// Desktop servers without the desktop control fd (older apps, WSL backends: wsl.exe cannot pass
// fds) cannot be updated from here, and their desktop app is not necessarily the stale part.
export const UPDATE_ON_THAT_MACHINE = msg("update T3 Code on that machine");

export function machineUnavailableReason(
  machine: UpdatableMachine,
  resolve: M = mSource,
): string | null {
  if (machine.turnedOff === true) {
    return resolve(
      msg({ context: "why a server update was skipped: its saved connection is off" })`turned off`,
    );
  }
  if (!machine.connected) return machine.connectionError ?? resolve(msg("not connected"));
  if (machine.serverConfig === null)
    return resolve(
      msg({
        context: "why a server update was skipped: its settings have not arrived yet",
      })`still loading`,
    );
  if (!machine.canMaintain) return resolve(msg("no permission"));
  if (machine.updateState.status === "running") return resolve(msg("already updating"));
  return null;
}

/**
 * The server refuses these with the same message; say so before the run instead of after.
 * `targetVersion` is undefined when the server picks its own version, as desktop apps do.
 */
export function managedMachineUpdateDenial(
  config: ManagedConfig,
  targetVersion: string | undefined,
  resolve: M = mSource,
): string | undefined {
  const policy = config.managedPolicy;
  return (
    managedUpdatesDenial(policy, resolve) ??
    (policy !== undefined &&
    policy.limits?.updates?.allowNightly === false &&
    targetVersion !== undefined &&
    cliReleaseChannelOf(targetVersion) !== "stable"
      ? managedNightlyDeniedMessage(policy.organization, resolve)
      : undefined)
  );
}

/**
 * Picks the version each machine moves to. A managed server's update mirror can trail the registry,
 * so it moves only to `appVersion`. Every other server does the same when the one serving this app
 * refuses `targetVersion`, so none moves ahead of the app.
 */
export function machineTargetVersion(
  machines: ReadonlyArray<UpdatableMachine>,
  targetVersion: string,
  appVersion: string,
): (machine: UpdatableMachine) => string {
  const appCannotFollow = machines.some(
    ({ servesThisApp, serverConfig }) =>
      servesThisApp === true && refusedUpdateReason(serverConfig, targetVersion) !== null,
  );
  return ({ servesThisApp, serverConfig }) =>
    serverConfig?.managedPolicy !== undefined || (appCannotFollow && servesThisApp !== true)
      ? appVersion
      : targetVersion;
}

/** Why this machine's server can't be moved to `targetVersion` from here, or null. */
export function serverUpdateSkipReason(
  machine: UpdatableMachine,
  targetVersion: string,
  resolve: M = mSource,
): string | null {
  const config = machine.serverConfig;
  const unavailable = machineUnavailableReason(machine, resolve);
  if (config === null || unavailable !== null) return unavailable ?? resolve(msg("not connected"));
  const { serverSelfUpdate, desktopAppUpdate } = config.environment.capabilities;
  const denial = managedMachineUpdateDenial(
    config,
    serverSelfUpdate === "desktop-managed" ? undefined : targetVersion,
    resolve,
  );
  if (denial !== undefined) return denial;
  if (serverSelfUpdate === undefined) return resolve(msg("needs a manual update"));
  return serverSelfUpdate === "desktop-managed" && desktopAppUpdate !== true
    ? resolve(UPDATE_ON_THAT_MACHINE)
    : null;
}

/** Whether the server can install an update itself, or have its desktop app do it. */
export const supportsServerUpdate = ({
  serverSelfUpdate,
  desktopAppUpdate,
}: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">): boolean =>
  serverSelfUpdate !== undefined &&
  (serverSelfUpdate !== "desktop-managed" || desktopAppUpdate === true);

export interface ServerUpdatePlanEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly targetVersion: string;
}

export interface ServerUpdateIssue {
  readonly label: string;
  readonly reason: string;
}

export interface UpdateServersResult {
  readonly updated: number;
  readonly issues: ReadonlyArray<ServerUpdateIssue>;
}

interface FindUpdateSteps {
  /** The newest release on `version`'s channel, or null when it is current. */
  readonly findUpdate: (version: string) => Promise<string | null>;
  readonly errorText: (error: unknown) => string;
}

/**
 * The connected servers with a newer release on their own channel, and those that can't take it.
 * Machines that are off or offline are left out: whether they have an update is unknown.
 */
export async function findServerUpdates(
  machines: ReadonlyArray<UpdatableMachine>,
  steps: FindUpdateSteps,
  resolve: M = mSource,
): Promise<{
  readonly plan: ReadonlyArray<ServerUpdatePlanEntry>;
  readonly issues: ReadonlyArray<ServerUpdateIssue>;
}> {
  const issues: ServerUpdateIssue[] = [];
  const plan: ServerUpdatePlanEntry[] = [];
  const lookups = new Map<string, Promise<string | null>>();
  await Promise.all(
    machines.map(async (machine) => {
      const version = machine.serverConfig?.environment.serverVersion;
      if (!machine.connected || version === undefined) return;
      const lookup = lookups.get(version) ?? steps.findUpdate(version);
      lookups.set(version, lookup);
      const { environmentId, label } = machine;
      try {
        const targetVersion = await lookup;
        if (targetVersion === null) return;
        const reason =
          serverUpdateSkipReason(machine, targetVersion, resolve) ??
          refusedUpdateReason(machine.serverConfig, targetVersion);
        if (reason === null) plan.push({ environmentId, label, targetVersion });
        else issues.push({ label, reason });
      } catch (error) {
        issues.push({ label, reason: steps.errorText(error) });
      }
    }),
  );
  return { plan, issues };
}

/** Changes when `findServerUpdates` may answer differently, so a list knows when to look again. */
export const serverUpdatesKey = (machines: ReadonlyArray<UpdatableMachine>): string =>
  JSON.stringify(
    machines.flatMap(({ environmentId, connected, canMaintain, serverConfig, updateState }) =>
      connected && serverConfig !== null
        ? [
            [
              environmentId,
              serverConfig.environment.serverVersion,
              canMaintain,
              updateState.status === "running",
              serverConfig.refusedUpdates ?? null,
              serverConfig.managedPolicy ?? null,
            ],
          ]
        : [],
    ),
  );

/** The line over the list when servers are behind, or null. */
export function serverUpdatesText(
  plan: ReadonlyArray<ServerUpdatePlanEntry>,
  resolve: M = mSource,
): { readonly title: string; readonly line: string | null } | null {
  const [first] = plan;
  if (first === undefined) return null;
  const count = plan.length;
  return {
    title: resolve(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} machine can update`,
          other: part`${{ count }} machines can update`,
        },
      )}`,
    ),
    line: plan.every(({ targetVersion }) => targetVersion === first.targetVersion)
      ? resolve(msg`To ${{ version: shortReleaseVersion(first.targetVersion) }}`)
      : null,
  };
}

/** Updates every server `findServerUpdates` finds. Resolves null when declined. */
export async function updateServers(
  machines: ReadonlyArray<UpdatableMachine>,
  steps: FindUpdateSteps & {
    readonly confirm: (servers: ReadonlyArray<ServerUpdatePlanEntry>) => Promise<boolean>;
    /** The version it runs by now: another client may have updated it since the plan was made. */
    readonly runningVersion: (environmentId: EnvironmentId) => string | undefined;
    /** Resolves the failure to show, or null once updated. */
    readonly update: (server: ServerUpdatePlanEntry) => Promise<string | null>;
  },
  resolve: M = mSource,
): Promise<UpdateServersResult | null> {
  const found = await findServerUpdates(machines, steps, resolve);
  const { plan } = found;
  const issues = [...found.issues];
  if (plan.length === 0) return { updated: 0, issues };
  if (!(await steps.confirm(plan))) return null;
  const due = plan.filter(({ environmentId, targetVersion }) => {
    const running = steps.runningVersion(environmentId);
    return running === undefined || compareSemverVersions(running, targetVersion) < 0;
  });
  const failures = await Promise.all(due.map((server) => steps.update(server)));
  failures.forEach((reason, index) => {
    if (reason !== null) issues.push({ label: due[index]!.label, reason });
  });
  return { updated: failures.filter((reason) => reason === null).length, issues };
}

/** The line under the list once a run ended, and what a tap on its problem shows. */
export function updateServersResultText(
  { updated, issues }: UpdateServersResult,
  resolve: M = mSource,
): { readonly summary: string | null; readonly problem: string | null; readonly details: string } {
  const count = issues.length;
  return {
    summary:
      updated > 0
        ? resolve(
            msg`${plural(
              { count: updated },
              {
                one: part`Updated ${{ count: updated }} server.`,
                other: part`Updated ${{ count: updated }} servers.`,
              },
            )}`,
          )
        : count === 0
          ? resolve(msg("Connected servers are up to date."))
          : null,
    problem:
      count === 0
        ? null
        : count === 1
          ? resolve(msg`${{ environment: issues[0]!.label }} was not updated`)
          : resolve(
              msg`${plural(
                { count },
                {
                  one: part`${{ count }} server was not updated`,
                  other: part`${{ count }} servers were not updated`,
                },
              )}`,
            ),
    details: issues.map(({ label, reason }) => `${label}: ${reason}`).join("\n"),
  };
}
