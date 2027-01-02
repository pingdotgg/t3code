import {
  managedNightlyDeniedMessage,
  managedUpdatesDenial,
} from "@t3tools/client-runtime/contract-labels";
import { refusedUpdateReason, type ServerUpdateState } from "@t3tools/client-runtime/state/server";
import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { type DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { type ServerConfig, type ServerProvider } from "@t3tools/contracts/server";
import {
  type ServerInstallation,
  type ServerSelfUpdateCapability,
} from "@t3tools/contracts/environment";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import { currentLocale, localeOf } from "../../i18n/messages.ts";
import { type ChannelSwitchRelease, channelSwitchBlockReason } from "./trackSwitch.ts";

// Port of apps/web's updateEverything.logic.ts and the provider-candidate half of
// ProviderUpdateLaunchNotification.logic.ts: who an "update everything" run or a track switch
// moves, why the rest are skipped, and how the run reads while it goes.

export interface ServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly selfUpdate: ServerSelfUpdateCapability | null;
  readonly installation?: ServerInstallation | undefined;
  readonly desktopAppUpdate?: boolean;
  readonly targetVersion: string;
  /** Set only by a track switch; the host's desktop app moves to this track. */
  readonly channel?: DesktopUpdateChannel;
  /** A track switch's checked release migration; the host re-checks its own database. */
  readonly targetDatabaseMigration?: number;
  /** The host already runs its track's newest build and only saves the track. */
  readonly trackOnly?: boolean;
}

export type ServerUpdateOutcome =
  | { readonly status: "updated" | "skipped" }
  | { readonly status: "failed"; readonly message: string };

export interface UpdateEverythingMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: {
    readonly environment: ServerConfig["environment"];
    readonly settings: Pick<ServerConfig["settings"], "continueThreadsAfterServerUpdate">;
    readonly managedPolicy?: ServerConfig["managedPolicy"];
    readonly refusedUpdates?: NonNullable<ServerConfig["refusedUpdates"]>;
  } | null;
  readonly connected: boolean;
  readonly connectionError?: string | null;
  readonly turnedOff?: boolean;
  readonly hostedByThisApp: boolean;
  readonly canMaintain: boolean;
  readonly updateState: ServerUpdateState;
}

/** apps/web's resolveVersionMismatch, as a yes/no: is the server behind `clientVersion`? */
export function serverIsBehind(serverVersion: string | null | undefined, clientVersion: string) {
  const client = clientVersion.trim();
  const server = serverVersion?.trim() ?? "";
  if (client === "" || server === "") return false;
  const core = (version: string) => version.replace(/[-+].*$/, "");
  const nightly =
    parseSemver(client)?.prerelease[0] === "nightly" &&
    parseSemver(server)?.prerelease[0] === "nightly";
  return parseSemver(core(client)) && parseSemver(core(server))
    ? compareSemverVersions(nightly ? server : core(server), nightly ? client : core(client)) < 0
    : server !== client;
}

const selfUpdateOf = (config: Pick<ServerConfig, "environment">) =>
  config.environment.capabilities.serverSelfUpdate ?? null;
const supportsDesktopAppUpdate = (config: Pick<ServerConfig, "environment">) =>
  config.environment.capabilities.desktopAppUpdate === true;

export interface RestartingMachine {
  readonly environmentId: EnvironmentId;
  readonly continuesThreads: boolean;
}

export function collectRestartingMachines(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  servers: ReadonlyArray<Pick<ServerUpdateTarget, "environmentId">>,
  installsLocal: boolean,
): RestartingMachine[] {
  const updated = new Set(servers.map((server) => server.environmentId));
  return machines.flatMap((machine) => {
    const config = machine.serverConfig;
    if (
      config === null ||
      !machine.connected ||
      !(updated.has(machine.environmentId) || (installsLocal && machine.hostedByThisApp))
    ) {
      return [];
    }
    return [
      {
        environmentId: machine.environmentId,
        continuesThreads: config.settings.continueThreadsAfterServerUpdate === true,
      },
    ];
  });
}

export interface SkippedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: string;
}

const UPDATE_ON_THAT_MACHINE = msg("update T3 Code on that machine");

function unavailableReason(machine: UpdateEverythingMachine, m: M): string | null {
  if (machine.turnedOff === true) {
    return m(
      msg({ context: "why a server update was skipped: its saved connection is off" })`turned off`,
    );
  }
  if (!machine.connected) return machine.connectionError ?? m(msg("not connected"));
  if (machine.serverConfig === null) {
    return m(
      msg({
        context: "why a server update was skipped: its settings have not arrived yet",
      })`still loading`,
    );
  }
  if (!machine.canMaintain) return m(msg("no permission"));
  if (machine.updateState.status === "running") return m(msg("already updating"));
  return null;
}

/**
 * The registry can know a release this app's own check has not found yet. Only a newer release on
 * the app's track raises the version servers move to.
 */
export function resolveFleetTargetVersion(
  appTarget: string,
  registryVersion: string | null,
): string {
  return registryVersion !== null &&
    cliReleaseChannelOf(registryVersion) === cliReleaseChannelOf(appTarget) &&
    compareSemverVersions(registryVersion, appTarget) > 0
    ? registryVersion
    : appTarget;
}

/** The server refuses these with the same message; say so before the run instead of after. */
function managedMachineUpdateDenial(
  config: NonNullable<UpdateEverythingMachine["serverConfig"]>,
  targetVersion: string | undefined,
  m: M,
): string | undefined {
  const policy = config.managedPolicy;
  return (
    managedUpdatesDenial(policy, m) ??
    (policy !== undefined &&
    policy.limits?.updates?.allowNightly === false &&
    targetVersion !== undefined &&
    cliReleaseChannelOf(targetVersion) !== "stable"
      ? managedNightlyDeniedMessage(policy.organization, m)
      : undefined)
  );
}

/** Skip current and app-hosted servers; the latter update with the app and would relaunch mid-run. */
export function collectServerUpdateTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  targetVersion: string,
  m: M,
): {
  readonly targets: ServerUpdateTarget[];
  readonly skipped: SkippedMachine[];
  /** A server refused this release itself, so nothing else tells the user it is behind. */
  readonly hasRefusal: boolean;
} {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  let hasRefusal = false;
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    if (config !== null && !serverIsBehind(config.environment.serverVersion, targetVersion)) {
      continue;
    }
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const unavailable = unavailableReason(machine, m);
    if (config === null || unavailable !== null) {
      skip(unavailable ?? m(msg("not connected")));
      continue;
    }
    const selfUpdate = selfUpdateOf(config);
    const managedDenial = managedMachineUpdateDenial(
      config,
      selfUpdate === "desktop-managed" ? undefined : targetVersion,
      m,
    );
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const desktopAppUpdate = supportsDesktopAppUpdate(config);
    if (selfUpdate === null) {
      skip(m(msg("needs a manual update")));
      continue;
    }
    if (selfUpdate === "desktop-managed" && !desktopAppUpdate) {
      skip(m(UPDATE_ON_THAT_MACHINE));
      continue;
    }
    const serverChannel = cliReleaseChannelOf(config.environment.serverVersion);
    // A desktop app installs its own track's newest release; a Nightly host behind a Stable
    // target has something newer, a Stable host may not.
    if (
      serverChannel !== cliReleaseChannelOf(targetVersion) &&
      (selfUpdate !== "desktop-managed" || serverChannel === "stable")
    ) {
      skip(m(msg`on the ${{ channel: serverChannel }} channel`));
      continue;
    }
    const refusal = refusedUpdateReason(config, targetVersion);
    if (refusal !== null) {
      skip(refusal);
      hasRefusal = true;
      continue;
    }
    targets.push({
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      installation: config.environment.capabilities.serverInstallation,
      desktopAppUpdate,
      targetVersion,
    });
  }
  return { targets, skipped, hasRefusal };
}

function isOnTrack(version: string, channel: DesktopUpdateChannel): boolean {
  return cliReleaseChannelOf(version) !== "preview" && desktopUpdateChannelOf(version) === channel;
}

/** How a switch moves a host, or why it never can from here, whatever the release. */
function trackSwitchMove(
  config: NonNullable<UpdateEverythingMachine["serverConfig"]>,
  sameTrack: boolean,
  m: M,
): { readonly selfUpdate: ServerSelfUpdateCapability } | { readonly skip: string } {
  if (cliReleaseChannelOf(config.environment.serverVersion) === "preview") {
    return { skip: m(msg("runs a preview build")) };
  }
  const selfUpdate = selfUpdateOf(config);
  if (selfUpdate === null) return { skip: m(msg("needs a manual update")) };
  if (selfUpdate !== "desktop-managed") return { selfUpdate };
  if (config.environment.capabilities.desktopAppChannelSwitch !== true) {
    return {
      skip: m(sameTrack ? UPDATE_ON_THAT_MACHINE : msg("change the update track on that machine")),
    };
  }
  // Squirrel.Mac renames the bundle for the new track and then cannot relaunch it.
  if (!sameTrack && config.environment.platform.os === "darwin") {
    return { skip: m(msg("switch the Mac app on that Mac")) };
  }
  return { selfUpdate };
}

/** Servers move to the release; desktop-managed hosts reinstall their app on its track. A desktop
 * host already current gets a track-only request, since its saved track may still differ. Each
 * host's database must know every migration it holds before it is a target. */
export function collectChannelSwitchTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  release: ChannelSwitchRelease,
  m: M,
): { readonly targets: ServerUpdateTarget[]; readonly skipped: SkippedMachine[] } {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const target = (
      selfUpdate: ServerSelfUpdateCapability,
      targetVersion: string,
    ): ServerUpdateTarget => ({
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      installation: config?.environment.capabilities.serverInstallation,
      desktopAppUpdate: config !== null && supportsDesktopAppUpdate(config),
      targetVersion,
      ...(selfUpdate === "desktop-managed" ? { channel: release.channel } : {}),
      ...(release.databaseMigration === undefined
        ? {}
        : { targetDatabaseMigration: release.databaseMigration }),
    });
    const serverVersion = config?.environment.serverVersion;
    const sameTrack = serverVersion !== undefined && isOnTrack(serverVersion, release.channel);
    if (config !== null && sameTrack && !serverIsBehind(serverVersion, release.version)) {
      const move = trackSwitchMove(config, true, m);
      if (
        !("skip" in move) &&
        move.selfUpdate === "desktop-managed" &&
        unavailableReason(machine, m) === null &&
        managedMachineUpdateDenial(config, release.version, m) === undefined
      ) {
        targets.push({ ...target(move.selfUpdate, serverVersion), trackOnly: true });
      }
      continue;
    }
    const unavailable = unavailableReason(machine, m);
    if (config === null || serverVersion === undefined || unavailable !== null) {
      skip(unavailable ?? m(msg("not connected")));
      continue;
    }
    const managedDenial = managedMachineUpdateDenial(config, release.version, m);
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const move = trackSwitchMove(config, sameTrack, m);
    if ("skip" in move) {
      skip(move.skip);
      continue;
    }
    const blocked = channelSwitchBlockReason(
      serverVersion,
      release,
      config.environment.databaseMigration,
      m,
    );
    if (blocked !== null) {
      skip(blocked);
      continue;
    }
    // Service launchers only accept newer versions, so leaving for an older release is manual.
    if (
      move.selfUpdate === "boot-service" &&
      compareSemverVersions(release.version, serverVersion) <= 0
    ) {
      skip(
        m(
          msg`run \`${{ command: `t3 update --channel ${release.channel === "nightly" ? "nightly" : "stable"} --allow-downgrade` }}\` there`,
        ),
      );
      continue;
    }
    const refusal = refusedUpdateReason(config, release.version);
    if (refusal !== null) {
      skip(refusal);
      continue;
    }
    targets.push(target(move.selfUpdate, release.version));
  }
  return { targets, skipped };
}

/** A remote host on the other track that a switch can still move, for retrying a partial switch. */
export function awaitsTrackSwitch(
  machine: Pick<UpdateEverythingMachine, "serverConfig" | "hostedByThisApp">,
  channel: DesktopUpdateChannel,
  m: M,
): boolean {
  const config = machine.serverConfig;
  return (
    !machine.hostedByThisApp &&
    config !== null &&
    !isOnTrack(config.environment.serverVersion, channel) &&
    !("skip" in trackSwitchMove(config, false, m))
  );
}

/** When no machine moves, confirming only saves the track; when that track is already saved too,
 * confirming would do nothing. Track-only hosts are not rows but still get a request. */
export function nothingToMove(
  input: {
    readonly label: string;
    readonly channel: DesktopUpdateChannel;
    readonly savedChannel: DesktopUpdateChannel | null;
    readonly switchesLocal: boolean;
    readonly crossesLocal: boolean;
    readonly rows: ReadonlyArray<{ readonly skipped: string | null }>;
    readonly hasTargets: boolean;
  },
  m: M,
): { readonly note: string | null; readonly disabledReason: string | null } {
  if (input.switchesLocal || input.rows.some((row) => row.skipped === null)) {
    return { note: null, disabledReason: null };
  }
  const label = input.label;
  const allOnTrack = input.rows.length === 0 && !input.crossesLocal;
  if (!input.hasTargets && input.savedChannel === input.channel) {
    return {
      note: null,
      disabledReason: allOnTrack
        ? m(msg`Every connected machine is already on ${{ label }}.`)
        : m(msg`No machine can switch to ${{ label }} now.`),
    };
  }
  return {
    note: allOnTrack
      ? m(msg`Every connected machine is already on ${{ label }}. This only saves the track.`)
      : m(msg`No machine can switch to ${{ label }} now. This only saves the track.`),
    disabledReason: null,
  };
}

export interface ProviderUpdateCandidate {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
}

const isCandidate = (provider: ServerProvider) =>
  provider.enabled &&
  provider.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
  provider.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
  provider.versionAdvisory?.status === "behind_latest" &&
  provider.versionAdvisory.latestVersion !== null;

const isActive = (provider: ServerProvider) =>
  provider.updateState?.status === "queued" || provider.updateState?.status === "running";

/** apps/web's collectProviderUpdateCandidates + canOneClickUpdateProviderCandidate: one per
 * driver (its default instance first, else the newest check), only when every behind instance
 * of that driver shares one update command. */
export function oneClickProviderUpdates(
  providers: ReadonlyArray<ServerProvider>,
): ProviderUpdateCandidate[] {
  const byDriver = new Map<ProviderDriverKind, ServerProvider>();
  for (const provider of providers.filter(isCandidate)) {
    const current = byDriver.get(provider.driver);
    const defaultId = defaultInstanceIdForDriver(provider.driver);
    const chosen =
      current === undefined || provider.instanceId === defaultId
        ? provider
        : current.instanceId === defaultId
          ? current
          : provider.checkedAt.localeCompare(current.checkedAt) >= 0
            ? provider
            : current;
    byDriver.set(provider.driver, chosen);
  }
  return [...byDriver.values()].flatMap((candidate) => {
    const advisory = candidate.versionAdvisory;
    if (isActive(candidate) || advisory?.canUpdate !== true || advisory.updateCommand === null) {
      return [];
    }
    const commands = new Set<string>();
    for (const provider of providers) {
      if (provider.driver !== candidate.driver || !isCandidate(provider)) continue;
      const other = provider.versionAdvisory;
      if (!other || other.canUpdate !== true || other.updateCommand === null) return [];
      commands.add(other.updateCommand);
    }
    return commands.size === 1
      ? [{ driver: candidate.driver, instanceId: candidate.instanceId }]
      : [];
  });
}

export type ProviderUpdateOutcome =
  | { readonly status: "interrupted" }
  | { readonly status: "updated"; readonly driver: ProviderDriverKind }
  | { readonly status: "failed"; readonly line: string };

/** One provider updated on several machines counts once, as apps/web. */
export const countUpdatedProviders = (outcomes: ReadonlyArray<ProviderUpdateOutcome>) =>
  new Set(outcomes.flatMap((outcome) => (outcome.status === "updated" ? [outcome.driver] : [])))
    .size;

export type UpdateRunMachineStatus =
  | "providers"
  | "waiting"
  | "downloading"
  | "restarting"
  | "done"
  | "failed";

export interface UpdateRunMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly updatesProviders: boolean;
  readonly server: ServerUpdateTarget | null;
  readonly handedOffVersion: string | null;
  readonly startedAt: number;
  readonly result: "done" | "failed" | null;
  readonly failure: string | null;
  readonly providerFailure: string | null;
}

export interface UpdateEverythingRun {
  /** Track switches retry through their planner, which re-checks each database. */
  readonly trackSwitch?: boolean;
  readonly localVersion: string | null;
  readonly phase: "updating" | "countdown" | "installing";
  readonly restartAt: number | null;
  readonly machines: ReadonlyArray<UpdateRunMachine>;
}

/** A machine's provider failure: the first failed line, else a note that one was interrupted. */
export function machineProviderFailure(
  outcomes: ReadonlyArray<ProviderUpdateOutcome>,
  m: M,
): string | null {
  const failed = outcomes.find((outcome) => outcome.status === "failed");
  if (failed?.status === "failed") return failed.line;
  return outcomes.some((outcome) => outcome.status === "interrupted")
    ? m(msg("Provider update interrupted"))
    : null;
}

/** apps/web: a machine's row leaves the provider step once its own providers finish. */
export function finishMachineProviders(
  machine: UpdateRunMachine,
  failure: string | null,
): UpdateRunMachine {
  if (machine.server !== null) {
    return { ...machine, updatesProviders: false, providerFailure: failure };
  }
  return {
    ...machine,
    updatesProviders: false,
    result: failure === null ? "done" : "failed",
    failure,
  };
}

export function resolveUpdateRunMachineStatus(
  machine: UpdateRunMachine,
  serverState: ServerUpdateState,
): UpdateRunMachineStatus {
  if (machine.result !== null) return machine.result;
  if (machine.handedOffVersion !== null) return "restarting";
  if (machine.updatesProviders) return "providers";
  if (machine.server !== null && serverState.status === "running") {
    return serverState.stage === "resuming" ? "restarting" : "downloading";
  }
  return "waiting";
}

export function isServerUpdateHandedOff(state: ServerUpdateState): boolean {
  return state.status === "running" && state.stage === "resuming";
}

export function closeFinishedUpdateRun(run: UpdateEverythingRun): UpdateEverythingRun | null {
  return run.phase === "updating" &&
    run.localVersion === null &&
    run.machines.every((machine) => machine.result === "done")
    ? null
    : run;
}

/** "current": the server already runs the target, so retrying it only settles the row. */
export type RestoredRetry = ServerUpdateTarget | "current";

/** A row restored after this app relaunched keeps only its target version, so its retry is
 * rebuilt from the server as it is now. Null when there is nothing to retry. */
export function resolveRestoredRetry(
  machine: UpdateRunMachine,
  machines: ReadonlyArray<UpdateEverythingMachine>,
  m: M,
): RestoredRetry | null {
  const targetVersion = machine.handedOffVersion;
  if (machine.result !== "failed" || machine.server !== null || targetVersion === null) return null;
  const current = machines.find(({ environmentId }) => environmentId === machine.environmentId);
  if (current === undefined) return null;
  const config = current.serverConfig;
  if (
    current.connected &&
    config !== null &&
    !serverIsBehind(config.environment.serverVersion, targetVersion)
  ) {
    return "current";
  }
  return collectServerUpdateTargets([current], targetVersion, m).targets[0] ?? null;
}

const UPDATE_SLOW_AFTER_MS = 3 * 60 * 1000;

export function formatUpdateElapsed(ms: number, m: M): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return m(msg("<1m"));
  if (minutes < 60) return m(msg`${{ minutes }}m`);
  return m(msg`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m`);
}

export interface UpdateRunMachineView {
  readonly machine: UpdateRunMachine;
  readonly status: UpdateRunMachineStatus;
  readonly restoredRetry: RestoredRetry | null;
}

export type UpdateRunLocalState =
  | { readonly status: "downloading"; readonly percent: number | null }
  | { readonly status: "waiting" }
  | null;

export interface UpdateCapsuleView {
  readonly tone: "default" | "slow" | "failed";
  readonly label: string;
  readonly slow?: { readonly status: string; readonly elapsed: string };
  readonly action: "later" | "retry" | "dismiss" | null;
}

const RUN_STATUS_LABELS: Record<UpdateRunMachineStatus, string> = {
  providers: msg("updating providers"),
  waiting: msg("waiting"),
  downloading: msg("downloading"),
  restarting: msg("restarting"),
  done: msg("done"),
  failed: msg("failed"),
};

export const runStatusLabel = (status: UpdateRunMachineStatus, m: M) =>
  m(RUN_STATUS_LABELS[status]);

const isRunActive = (status: UpdateRunMachineStatus) => status !== "done" && status !== "failed";

export function describeUpdateCapsule(
  run: UpdateEverythingRun,
  machines: ReadonlyArray<UpdateRunMachineView>,
  local: UpdateRunLocalState,
  now: number,
  m: M,
): UpdateCapsuleView {
  if (run.phase === "countdown" && run.restartAt !== null) {
    const seconds = Math.max(0, Math.ceil((run.restartAt - now) / 1000));
    return {
      tone: "default",
      label: m(msg`Restart in ${{ seconds }}s`),
      action: "later",
    };
  }
  if (run.phase === "installing") {
    return { tone: "default", label: m(msg("Restarting…")), action: null };
  }
  const active = machines.filter(({ status }) => isRunActive(status) && status !== "waiting");
  const slowest = active.toSorted((a, b) => a.machine.startedAt - b.machine.startedAt)[0];
  if (slowest && now - slowest.machine.startedAt >= UPDATE_SLOW_AFTER_MS) {
    return {
      tone: "slow",
      label: slowest.machine.label,
      slow: {
        status: runStatusLabel(slowest.status, m),
        elapsed: formatUpdateElapsed(now - slowest.machine.startedAt, m),
      },
      action: null,
    };
  }
  const done = machines.filter(({ status }) => status === "done").length;
  if (machines.some(({ status }) => isRunActive(status))) {
    return {
      tone: "default",
      label: m(msg`${{ done }} of ${{ total: machines.length }} updated`),
      action: null,
    };
  }
  if (local?.status === "downloading") {
    return {
      tone: "default",
      label:
        local.percent === null
          ? m(msg("Downloading"))
          : m(msg`Downloading ${{ percent: Math.floor(local.percent) }}%`),
      action: null,
    };
  }
  const failed = machines.filter(({ status }) => status === "failed");
  if (failed.length > 0) {
    return {
      tone: "failed",
      label:
        failed.length === 1
          ? m(msg`${{ machine: failed[0]!.machine.label }} failed`)
          : m(
              msg`${plural({ count: failed.length }, { one: part`${{ count: failed.length }} failed`, other: part`${{ count: failed.length }} failed` })}`,
            ),
      action:
        !run.trackSwitch &&
        failed.some(
          ({ machine, restoredRetry }) => machine.server !== null || restoredRetry !== null,
        )
          ? "retry"
          : "dismiss",
    };
  }
  return {
    tone: "default",
    label: m(msg`${{ done }} of ${{ total: machines.length }} updated`),
    action: null,
  };
}

export interface UpdateEverythingResult {
  readonly localVersion: string | null;
  readonly updatedServers: number;
  readonly updatedProviders: number;
  readonly failures: ReadonlyArray<string>;
  readonly restarting: ReadonlyArray<string>;
}

export function collectUpdateEverythingResult(
  input: {
    readonly localVersion: string | null;
    readonly localFailures: ReadonlyArray<string>;
    readonly servers: ReadonlyArray<{
      readonly label: string;
      readonly outcome: ServerUpdateOutcome;
    }>;
    readonly providers: ReadonlyArray<ProviderUpdateOutcome>;
  },
  m: M,
): UpdateEverythingResult {
  return {
    localVersion: input.localVersion,
    updatedServers: input.servers.filter(({ outcome }) => outcome.status === "updated").length,
    updatedProviders: countUpdatedProviders(input.providers),
    restarting: [],
    failures: [
      ...input.localFailures.map((failure) => m(msg`This app: ${{ failure }}`)),
      ...input.servers.flatMap(({ label, outcome }) =>
        outcome.status === "failed" ? [`${label}: ${outcome.message}`] : [],
      ),
      ...input.providers.flatMap((outcome) => (outcome.status === "failed" ? [outcome.line] : [])),
    ],
  };
}

export function getUpdateEverythingToastView(
  result: UpdateEverythingResult,
  appVersion: string,
  m: M,
): {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description?: string;
} | null {
  const updated = updateTargetsSentence(
    "updated",
    {
      app: result.localVersion !== null && result.localVersion === appVersion,
      servers: result.updatedServers,
      providers: result.updatedProviders,
    },
    m,
  );
  const restarting =
    result.restarting.length === 0
      ? []
      : [
          m(
            msg`${plural({ count: result.restarting.length }, { one: part`${{ machines: formatConjunctionList(result.restarting, localeOf(m) ?? currentLocale(), m) }} is still restarting.`, other: part`${{ machines: formatConjunctionList(result.restarting, localeOf(m) ?? currentLocale(), m) }} are still restarting.` })}`,
          ),
        ];
  if (result.failures.length === 0) {
    if (updated === null) return null;
    return {
      type: "success",
      title: updated,
      ...(restarting.length === 0 ? {} : { description: restarting.join("\n") }),
    };
  }
  return {
    type: "error",
    title: updated === null ? m(msg("Update failed")) : updated,
    description: [...result.failures, ...restarting].join("\n"),
  };
}

export interface UpdateEverythingRow {
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly app: "this-app" | "server" | "desktop-app" | null;
  readonly skipped: string | null;
  readonly providers: ReadonlyArray<string>;
}

function updateTargetsSentence(
  verb: "update" | "updated",
  targets: {
    readonly app: boolean;
    readonly servers: number;
    readonly providers: number;
    readonly providerMachines?: number;
  },
  m: M,
): string | null {
  const { app, servers, providers } = targets;
  const values = { servers, providers };
  const update = verb === "update";
  if (app && servers > 0 && providers > 0) {
    return update
      ? m(
          msg`Update this app, ${plural({ servers: values.servers }, { one: part`${{ servers: values.servers }} server`, other: part`${{ servers: values.servers }} servers` })}, and ${plural({ providers: values.providers }, { one: part`${{ providers: values.providers }} provider`, other: part`${{ providers: values.providers }} providers` })}`,
        )
      : m(
          msg`Updated this app, ${plural({ servers: values.servers }, { one: part`${{ servers: values.servers }} server`, other: part`${{ servers: values.servers }} servers` })}, and ${plural({ providers: values.providers }, { one: part`${{ providers: values.providers }} provider`, other: part`${{ providers: values.providers }} providers` })}`,
        );
  }
  if (app && servers > 0) {
    return update
      ? m(
          msg`Update this app and ${plural({ servers: values.servers }, { one: part`${{ servers: values.servers }} server`, other: part`${{ servers: values.servers }} servers` })}`,
        )
      : m(
          msg`Updated this app and ${plural({ servers: values.servers }, { one: part`${{ servers: values.servers }} server`, other: part`${{ servers: values.servers }} servers` })}`,
        );
  }
  if (app && providers > 0) {
    return update
      ? m(
          msg`Update this app and ${plural({ providers: values.providers }, { one: part`${{ providers: values.providers }} provider`, other: part`${{ providers: values.providers }} providers` })}`,
        )
      : m(
          msg`Updated this app and ${plural({ providers: values.providers }, { one: part`${{ providers: values.providers }} provider`, other: part`${{ providers: values.providers }} providers` })}`,
        );
  }
  if (servers > 0 && providers > 0) {
    return update
      ? m(
          msg`Update ${plural({ servers: values.servers }, { one: part`${{ servers: values.servers }} server`, other: part`${{ servers: values.servers }} servers` })} and ${plural({ providers: values.providers }, { one: part`${{ providers: values.providers }} provider`, other: part`${{ providers: values.providers }} providers` })}`,
        )
      : m(
          msg`Updated ${plural({ servers: values.servers }, { one: part`${{ servers: values.servers }} server`, other: part`${{ servers: values.servers }} servers` })} and ${plural({ providers: values.providers }, { one: part`${{ providers: values.providers }} provider`, other: part`${{ providers: values.providers }} providers` })}`,
        );
  }
  if (app) return update ? m(msg("Update this app")) : m(msg("Updated this app"));
  if (servers > 0) {
    return update
      ? m(
          msg`Update ${plural({ servers: values.servers }, { one: part`${{ servers: values.servers }} server`, other: part`${{ servers: values.servers }} servers` })}`,
        )
      : m(
          msg`Updated ${plural({ servers: values.servers }, { one: part`${{ servers: values.servers }} server`, other: part`${{ servers: values.servers }} servers` })}`,
        );
  }
  if (providers > 0) {
    const machines = targets.providerMachines ?? 0;
    if (update && machines > 1) {
      return m(
        msg`Update ${plural(
          { providers },
          {
            one: part`${{ providers }} provider`,
            other: part`${{ providers }} providers`,
          },
        )} on ${plural(
          { machines },
          {
            one: part`${{ machines }} machine`,
            other: part`${{ machines }} machines`,
          },
        )}`,
      );
    }
    return update
      ? m(
          msg`Update ${plural({ providers: values.providers }, { one: part`${{ providers: values.providers }} provider`, other: part`${{ providers: values.providers }} providers` })}`,
        )
      : m(
          msg`Updated ${plural({ providers: values.providers }, { one: part`${{ providers: values.providers }} provider`, other: part`${{ providers: values.providers }} providers` })}`,
        );
  }
  return null;
}

export interface UpdateEverythingPlan {
  readonly localVersion: string | null;
  readonly localMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly servers: ReadonlyArray<
    Pick<ServerUpdateTarget, "environmentId" | "serverLabel" | "selfUpdate" | "targetVersion">
  >;
  readonly providerMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly candidates: ReadonlyArray<Pick<ProviderUpdateCandidate, "driver">>;
  }>;
  readonly skipped: ReadonlyArray<SkippedMachine>;
}

/** One row per machine: this app's machines first, then servers, provider-only, and skipped. */
export function describeUpdateEverything(
  plan: UpdateEverythingPlan,
  m: M,
): {
  readonly summary: string;
  readonly version: string | null;
  readonly providerCount: number;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
} {
  const rows = new Map<EnvironmentId | null, UpdateEverythingRow>();
  const update = (
    environmentId: EnvironmentId | null,
    label: string,
    change: Partial<UpdateEverythingRow>,
  ) => {
    const row = rows.get(environmentId) ?? {
      environmentId,
      label,
      app: null,
      skipped: null,
      providers: [],
    };
    rows.set(environmentId, { ...row, ...change });
  };
  if (plan.localVersion) {
    if (plan.localMachines.length === 0) update(null, m(msg("This app")), { app: "this-app" });
    for (const machine of plan.localMachines) {
      update(machine.environmentId, machine.label, { app: "this-app" });
    }
  }
  for (const server of plan.servers) {
    update(server.environmentId, server.serverLabel, {
      app: server.selfUpdate === "desktop-managed" ? "desktop-app" : "server",
    });
  }
  const drivers = new Set<ProviderDriverKind>();
  for (const machine of plan.providerMachines) {
    const providers = machine.candidates.map(({ driver }) => {
      drivers.add(driver);
      return PROVIDER_DISPLAY_NAMES[driver] ?? driver;
    });
    update(machine.environmentId, machine.label, { providers });
  }
  for (const machine of plan.skipped) {
    update(machine.environmentId, machine.label, { skipped: machine.reason });
  }
  const providerCount = drivers.size;
  const summary =
    updateTargetsSentence(
      "update",
      {
        app: Boolean(plan.localVersion),
        servers: plan.servers.length,
        providers: providerCount,
        providerMachines: plan.providerMachines.length,
      },
      m,
    ) ?? m(msg`Update ${{ items: "" }}`);
  return {
    summary,
    version:
      plan.localVersion ??
      plan.servers.find((server) => server.selfUpdate !== "desktop-managed")?.targetVersion ??
      null,
    providerCount,
    rows: Array.from(rows.values()),
  };
}
