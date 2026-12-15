import {
  defaultInstanceIdForDriver,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
  type ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import {
  CLI_RELEASES_PAGE_URL,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { mSource, msg, part, plural, type M, type Msg } from "gt-i18n";

import { managedNightlyDeniedMessage, managedUpdatesDenial } from "./contractLabels.ts";
import { runAtomCommand, type AtomCommand } from "./state/runtime.ts";
import type { ServerUpdateState } from "./state/server.ts";

export interface FleetUpdateMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly connectionError?: string | null;
  readonly outdated: boolean;
  /** Null when the version is unknown or the host uses a separate release source. */
  readonly serverVersion: string | null;
  readonly serverConfig:
    | (Pick<ServerConfig, "environment" | "providers" | "managedPolicy"> & {
        readonly settings: Pick<ServerConfig["settings"], "continueThreadsAfterServerUpdate">;
      })
    | null;
  readonly canMaintain: boolean;
  readonly canManageProviders: boolean;
  readonly updateState: ServerUpdateState;
  readonly runningThreadCount?: number;
}

export interface FleetReleaseCheckState {
  readonly versions: Readonly<Partial<Record<CliReleaseChannel, string>>>;
  readonly errors: Readonly<Partial<Record<CliReleaseChannel, string>>>;
  readonly outdatedErrors: ReadonlyMap<EnvironmentId, string>;
}

export const EMPTY_FLEET_RELEASE_CHECK: FleetReleaseCheckState = {
  versions: {},
  errors: {},
  outdatedErrors: new Map(),
};

export interface FleetServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly outdated: boolean;
  readonly selfUpdate: ServerSelfUpdateCapability | null;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly supportsStaging: boolean;
}

interface FleetProviderUpdateCandidate {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly currentVersion: string | null;
  readonly latestVersion: string;
}

interface FleetProviderMachineTargets {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly candidates: ReadonlyArray<FleetProviderUpdateCandidate>;
}

export interface FleetUpdateRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly server: {
    readonly kind: "server" | "desktop-app";
    readonly fromVersion: string;
    readonly targetVersion: string;
  } | null;
  readonly providers: ReadonlyArray<FleetProviderUpdateCandidate>;
  readonly skipped: string | null;
  readonly runningThreads: number;
  readonly continuesThreads: boolean;
}

interface FleetRunningThreadsSummary {
  readonly total: number;
  readonly continuing: number;
  readonly stopped: number;
}

export interface FleetUpdatePlan {
  readonly serverTargets: ReadonlyArray<FleetServerUpdateTarget>;
  readonly providerMachines: ReadonlyArray<FleetProviderMachineTargets>;
  readonly updatingRows: ReadonlyArray<FleetUpdateRow>;
  readonly skippedRows: ReadonlyArray<FleetUpdateRow>;
  readonly targetVersions: ReadonlyArray<string>;
  readonly providerUpdateCount: number;
  readonly runningThreads: FleetRunningThreadsSummary;
}

const UPDATE_ON_THAT_MACHINE = msg("update T3 Code on that machine");

function isProviderUpdateCandidate(provider: ServerProvider): provider is ServerProvider & {
  readonly versionAdvisory: NonNullable<ServerProvider["versionAdvisory"]> & {
    readonly status: "behind_latest";
    readonly latestVersion: string;
  };
} {
  return (
    provider.enabled &&
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
    provider.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.latestVersion !== null
  );
}

function chooseRepresentativeProvider(
  current: ServerProvider | undefined,
  candidate: ServerProvider,
): ServerProvider {
  if (current === undefined) return candidate;
  const defaultInstanceId = defaultInstanceIdForDriver(candidate.driver);
  if (candidate.instanceId === defaultInstanceId) return candidate;
  if (current.instanceId === defaultInstanceId) return current;
  return candidate.checkedAt.localeCompare(current.checkedAt) >= 0 ? candidate : current;
}

function canOneClickUpdateDriver(
  driver: ProviderDriverKind,
  providers: ReadonlyArray<ServerProvider>,
): boolean {
  const driverProviders = providers.filter((provider) => provider.driver === driver);
  if (driverProviders.length === 0) return false;
  // A null command is an installer T3 Code runs itself, such as a managed runtime.
  const updateCommands = new Set<string | null>();
  for (const provider of driverProviders) {
    if (!isProviderUpdateCandidate(provider)) continue;
    if (provider.versionAdvisory.canUpdate !== true) return false;
    updateCommands.add(provider.versionAdvisory.updateCommand);
  }
  return updateCommands.size === 1;
}

/** Updatable providers on one machine, deduplicated by driver and eligible for one-tap update. */
function collectFleetProviderUpdateCandidates(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<FleetProviderUpdateCandidate> {
  const representativeByDriver = new Map<
    ProviderDriverKind,
    ReturnType<typeof isProviderUpdateCandidate> extends boolean ? ServerProvider : never
  >();
  for (const provider of providers) {
    if (!isProviderUpdateCandidate(provider)) continue;
    representativeByDriver.set(
      provider.driver,
      chooseRepresentativeProvider(representativeByDriver.get(provider.driver), provider),
    );
  }
  const candidates: FleetProviderUpdateCandidate[] = [];
  for (const provider of representativeByDriver.values()) {
    const isActive =
      provider.updateState?.status === "queued" || provider.updateState?.status === "running";
    if (
      isActive ||
      provider.versionAdvisory?.canUpdate !== true ||
      provider.versionAdvisory.latestVersion === null ||
      !canOneClickUpdateDriver(provider.driver, providers)
    ) {
      continue;
    }
    candidates.push({
      driver: provider.driver,
      instanceId: provider.instanceId,
      displayName:
        PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.displayName ?? provider.driver,
      currentVersion: provider.version,
      latestVersion: provider.versionAdvisory.latestVersion,
    });
  }
  return candidates;
}

function managedMachineUpdateDenial(
  config: NonNullable<FleetUpdateMachine["serverConfig"]>,
  targetVersion: string | undefined,
  resolve: M,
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

/** Unique release channels needed to check every known machine version in the fleet. */
export function collectFleetReleaseChannels(
  machines: ReadonlyArray<
    Pick<FleetUpdateMachine, "enabled" | "connected" | "outdated" | "serverVersion">
  >,
): ReadonlyArray<CliReleaseChannel> {
  const channels = new Set<CliReleaseChannel>();
  for (const machine of machines) {
    if (!machine.enabled) continue;
    if (!machine.connected && !machine.outdated) continue;
    if (machine.serverVersion === null) continue;
    channels.add(cliReleaseChannelOf(machine.serverVersion));
  }
  return [...channels];
}

/**
 * Plans server and provider updates across all saved machines in the fleet.
 * Each server updates to the newest release on its own release channel.
 */
export function planFleetUpdate(
  machines: ReadonlyArray<FleetUpdateMachine>,
  releases: FleetReleaseCheckState,
  resolve: M = mSource,
): FleetUpdatePlan {
  const serverTargets: FleetServerUpdateTarget[] = [];
  const providerMachines: FleetProviderMachineTargets[] = [];
  const updatingRows: FleetUpdateRow[] = [];
  const skippedRows: FleetUpdateRow[] = [];
  const targetVersionSet = new Set<string>();
  let providerUpdateCount = 0;
  let runningContinuing = 0;
  let runningStopped = 0;

  for (const machine of machines) {
    if (!machine.enabled) {
      skippedRows.push({
        environmentId: machine.environmentId,
        label: machine.label,
        server: null,
        providers: [],
        skipped: resolve(
          msg({
            context: "why a server update was skipped: its saved connection is off",
          })`turned off`,
        ),
        runningThreads: 0,
        continuesThreads: false,
      });
      continue;
    }

    if (machine.outdated) {
      if (machine.updateState.status === "running") {
        skippedRows.push({
          environmentId: machine.environmentId,
          label: machine.label,
          server: null,
          providers: [],
          skipped: resolve(msg("already updating")),
          runningThreads: 0,
          continuesThreads: false,
        });
        continue;
      }
      const outdatedError = releases.outdatedErrors.get(machine.environmentId);
      if (outdatedError !== undefined) {
        skippedRows.push({
          environmentId: machine.environmentId,
          label: machine.label,
          server: null,
          providers: [],
          skipped: outdatedError,
          runningThreads: 0,
          continuesThreads: false,
        });
        continue;
      }
      if (machine.serverVersion === null) continue;
      const channel = cliReleaseChannelOf(machine.serverVersion);
      const channelError = releases.errors[channel];
      if (channelError !== undefined) {
        skippedRows.push({
          environmentId: machine.environmentId,
          label: machine.label,
          server: null,
          providers: [],
          skipped: channelError,
          runningThreads: 0,
          continuesThreads: false,
        });
        continue;
      }
      const latest = releases.versions[channel];
      if (latest !== undefined && compareSemverVersions(latest, machine.serverVersion) > 0) {
        serverTargets.push({
          environmentId: machine.environmentId,
          label: machine.label,
          outdated: true,
          selfUpdate: "boot-service",
          fromVersion: machine.serverVersion,
          targetVersion: latest,
          supportsStaging: false,
        });
        targetVersionSet.add(latest);
        updatingRows.push({
          environmentId: machine.environmentId,
          label: machine.label,
          server: { kind: "server", fromVersion: machine.serverVersion, targetVersion: latest },
          providers: [],
          skipped: null,
          runningThreads: 0,
          continuesThreads: false,
        });
      }
      continue;
    }

    if (!machine.connected) {
      skippedRows.push({
        environmentId: machine.environmentId,
        label: machine.label,
        server: null,
        providers: [],
        skipped: machine.connectionError ?? resolve(msg("not connected")),
        runningThreads: 0,
        continuesThreads: false,
      });
      continue;
    }

    const config = machine.serverConfig;
    if (config === null) {
      skippedRows.push({
        environmentId: machine.environmentId,
        label: machine.label,
        server: null,
        providers: [],
        skipped: resolve(
          msg({
            context: "why a server update was skipped: its settings have not arrived yet",
          })`still loading`,
        ),
        runningThreads: 0,
        continuesThreads: false,
      });
      continue;
    }

    const providers = machine.canManageProviders
      ? collectFleetProviderUpdateCandidates(config.providers)
      : [];
    if (providers.length > 0) {
      providerMachines.push({
        environmentId: machine.environmentId,
        label: machine.label,
        candidates: providers,
      });
      providerUpdateCount += providers.length;
    }

    const serverVersion = machine.serverVersion;
    const channel = serverVersion === null ? null : cliReleaseChannelOf(serverVersion);
    const channelError = channel === null ? undefined : releases.errors[channel];
    const latest = channel === null ? undefined : releases.versions[channel];
    let serverRow: FleetUpdateRow["server"] = null;
    let skippedReason: string | null = null;

    if (channelError !== undefined) {
      skippedReason = channelError;
    } else if (
      serverVersion !== null &&
      latest !== undefined &&
      compareSemverVersions(latest, serverVersion) > 0
    ) {
      const selfUpdate = config.environment.capabilities.serverSelfUpdate ?? null;
      const desktopAppUpdate = config.environment.capabilities.desktopAppUpdate === true;
      const managedDenial = managedMachineUpdateDenial(
        config,
        selfUpdate === "desktop-managed" ? undefined : latest,
        resolve,
      );
      if (!machine.canMaintain) {
        skippedReason = resolve(msg("no permission"));
      } else if (machine.updateState.status === "running") {
        skippedReason = resolve(msg("already updating"));
      } else if (managedDenial !== undefined) {
        skippedReason = managedDenial;
      } else if (selfUpdate === null) {
        skippedReason = resolve(msg("needs a manual update"));
      } else if (selfUpdate === "desktop-managed" && !desktopAppUpdate) {
        skippedReason = resolve(UPDATE_ON_THAT_MACHINE);
      } else {
        const target: FleetServerUpdateTarget = {
          environmentId: machine.environmentId,
          label: machine.label,
          outdated: false,
          selfUpdate,
          fromVersion: serverVersion,
          targetVersion: latest,
          supportsStaging: config.environment.capabilities.serverUpdateStaging === true,
        };
        serverTargets.push(target);
        targetVersionSet.add(latest);
        serverRow = {
          kind: selfUpdate === "desktop-managed" ? "desktop-app" : "server",
          fromVersion: serverVersion,
          targetVersion: latest,
        };
      }
    }

    const continuesThreads = config.settings.continueThreadsAfterServerUpdate === true;
    const restarts = serverRow !== null;
    const runningThreads = restarts ? (machine.runningThreadCount ?? 0) : 0;
    if (runningThreads > 0) {
      if (continuesThreads) runningContinuing += runningThreads;
      else runningStopped += runningThreads;
    }

    const row: FleetUpdateRow = {
      environmentId: machine.environmentId,
      label: machine.label,
      server: serverRow,
      providers,
      skipped: skippedReason,
      runningThreads,
      continuesThreads,
    };

    if (serverRow !== null || providers.length > 0) {
      updatingRows.push(row);
    }
    if (skippedReason !== null) {
      skippedRows.push(row);
    }
  }

  return {
    serverTargets,
    providerMachines,
    updatingRows,
    skippedRows,
    targetVersions: [...targetVersionSet],
    providerUpdateCount,
    runningThreads: {
      total: runningContinuing + runningStopped,
      continuing: runningContinuing,
      stopped: runningStopped,
    },
  };
}

const GithubReleaseSchema = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
});

// GitHub redirects `/releases/latest` to the releases index JSON (without `tag_name`) when a repo only has prereleases.
const GithubLatestReleaseSchema = Schema.Struct({
  tag_name: Schema.optionalKey(Schema.String),
  draft: Schema.optionalKey(Schema.Boolean),
});

class FleetReleaseLookupError extends Schema.TaggedError<FleetReleaseLookupError>()(
  "FleetReleaseLookupError",
  {
    message: Schema.String,
  },
) {}

function parseGithubReleaseFeed(feedXml: string): ReadonlyArray<{ readonly tag_name: string }> {
  return Array.from(
    feedXml.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g),
    ([, tag_name = ""]) => ({ tag_name }),
  );
}

/** Looks up the newest T3 Code release on a channel using GitHub's public release pages first. */
export const fetchLatestChannelRelease = Effect.fn("FleetUpdate.fetchLatestChannelRelease")(
  function* (channel: CliReleaseChannel, resolve: M = mSource) {
    const getChecked = (url: string, accept: string) =>
      HttpClient.get(url, { headers: { Accept: accept } }).pipe(
        Effect.filterOrFail(
          (response) => response.status >= 200 && response.status < 300,
          (response) =>
            new FleetReleaseLookupError({
              message: resolve(
                msg`Could not check releases (${{ status: response.status }}). Try again.`,
              ),
            }),
        ),
      );

    let firstReleases: ReadonlyArray<{ readonly tag_name: string; readonly draft?: boolean }>;
    if (channel === "stable") {
      const latest = yield* getChecked(`${CLI_RELEASES_PAGE_URL}/latest`, "application/json").pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(GithubLatestReleaseSchema)),
      );
      firstReleases =
        latest.tag_name !== undefined
          ? [
              {
                tag_name: latest.tag_name,
                ...(latest.draft !== undefined ? { draft: latest.draft } : {}),
              },
            ]
          : [];
    } else {
      firstReleases = parseGithubReleaseFeed(
        yield* getChecked(`${CLI_RELEASES_PAGE_URL}.atom`, "application/atom+xml").pipe(
          Effect.flatMap((response) => response.text),
        ),
      );
    }
    let version = newestCliReleaseVersion(firstReleases, channel);

    // The Atom feed only includes ten releases, so later nightlies can displace a published preview.
    for (let page = 1; version === undefined; page++) {
      const pageReleases = yield* getChecked(
        cliReleaseIndexPageUrl(page),
        "application/vnd.github+json",
      ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(GithubReleaseSchema))));
      version = newestCliReleaseVersion(pageReleases, channel);
      if (pageReleases.length < 100) break;
    }

    if (version === undefined) {
      return yield* new FleetReleaseLookupError({
        message: resolve(msg`No ${{ channel }} release was found.`),
      });
    }
    return version;
  },
);

export type FleetUpdateRunMachineStatus =
  | "providers"
  | "waiting"
  | "downloading"
  | "restarting"
  | "done"
  | "failed";

export const FLEET_RUN_STATUS_LABELS: Record<FleetUpdateRunMachineStatus, string> = {
  providers: msg("updating providers"),
  waiting: msg("waiting"),
  downloading: msg("downloading"),
  restarting: msg("restarting"),
  done: msg("done"),
  failed: msg("failed"),
};

export interface FleetUpdateRunMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly updatesProviders: boolean;
  readonly providerNames: ReadonlyArray<string>;
  readonly server: FleetServerUpdateTarget | null;
  readonly startedAt: number;
  readonly result: "done" | "failed" | null;
  readonly failure: string | null;
  readonly providerFailure: string | null;
}

export interface FleetUpdateRun {
  readonly phase: "providers" | "servers" | "done";
  readonly machines: ReadonlyArray<FleetUpdateRunMachine>;
}

export function createFleetUpdateRun(plan: FleetUpdatePlan, startedAt: number): FleetUpdateRun {
  const byId = new Map<EnvironmentId, FleetUpdateRunMachine>();
  for (const machine of plan.providerMachines) {
    byId.set(machine.environmentId, {
      environmentId: machine.environmentId,
      label: machine.label,
      updatesProviders: true,
      providerNames: machine.candidates.map((candidate) => candidate.displayName),
      server: null,
      startedAt,
      result: null,
      failure: null,
      providerFailure: null,
    });
  }
  for (const server of plan.serverTargets) {
    const existing = byId.get(server.environmentId);
    byId.set(server.environmentId, {
      environmentId: server.environmentId,
      label: server.label,
      updatesProviders: existing?.updatesProviders ?? false,
      providerNames: existing?.providerNames ?? [],
      server,
      startedAt,
      result: null,
      failure: null,
      providerFailure: null,
    });
  }
  return {
    phase: plan.providerMachines.length > 0 ? "providers" : "servers",
    machines: [...byId.values()],
  };
}

export function resolveFleetRunMachineStatus(
  machine: FleetUpdateRunMachine,
  phase: FleetUpdateRun["phase"],
  serverState: ServerUpdateState,
): FleetUpdateRunMachineStatus {
  if (machine.result !== null) return machine.result;
  if (phase === "providers" && machine.updatesProviders) return "providers";
  if (machine.server !== null && serverState.status === "running") {
    return serverState.stage === "resuming" ? "restarting" : "downloading";
  }
  return "waiting";
}

export function isFleetUpdateRunSettledSuccess(run: FleetUpdateRun | null): boolean {
  return (
    run !== null &&
    run.phase === "done" &&
    !isFleetUpdateRunActive(run) &&
    !hasFleetUpdateRunFailures(run)
  );
}

export function isServerAtTargetVersion(
  serverVersion: string | null | undefined,
  targetVersion: string,
): boolean {
  if (!serverVersion) return false;
  return compareSemverVersions(serverVersion, targetVersion) >= 0;
}

export function isFleetUpdateRunActive(run: FleetUpdateRun | null): boolean {
  return run !== null && run.machines.some((machine) => machine.result === null);
}

export function hasFleetUpdateRunFailures(run: FleetUpdateRun | null): boolean {
  return run !== null && run.machines.some((machine) => machine.result === "failed");
}

export function countFleetRunUpdated(run: FleetUpdateRun): {
  readonly done: number;
  readonly failed: number;
  readonly total: number;
} {
  let done = 0;
  let failed = 0;
  for (const machine of run.machines) {
    if (machine.result === "done") done += 1;
    else if (machine.result === "failed") failed += 1;
  }
  return { done, failed, total: run.machines.length };
}

export type FleetUpdateIndicator = "idle" | "available" | "running" | "failed";

export function fleetUpdateIndicator(
  run: FleetUpdateRun | null,
  hasUpdates = false,
): FleetUpdateIndicator {
  if (isFleetUpdateRunActive(run)) return "running";
  if (hasFleetUpdateRunFailures(run)) return "failed";
  return hasUpdates ? "available" : "idle";
}

const FLEET_CHECK_INTERVAL_MS = 30 * 60_000;

// Keep the due time across short app switches, but only run a timer while foregrounded.
function periodicFleetCheck<Key>(
  check: (registry: AtomRegistry.AtomRegistry, key: Key) => Promise<void>,
) {
  const dueAt = Atom.family((_key: Key) =>
    Atom.make(0).pipe(Atom.setIdleTTL(FLEET_CHECK_INTERVAL_MS)),
  );
  return Atom.family((key: Key) =>
    Atom.make((get) => {
      const nextCheck = dueAt(key);
      const registry = get.registry;
      // oxlint-disable-next-line effecttsgo/global-date -- The deadline survives suspension of native timers.
      const delay = Math.max(0, get(nextCheck) - Date.now());
      // oxlint-disable-next-line effecttsgo/global-timers -- The foreground atom owns this timer outside an Effect runtime.
      const timer = setTimeout(() => {
        // oxlint-disable-next-line effecttsgo/global-date -- Schedule from the actual wake time.
        registry.set(nextCheck, Date.now() + FLEET_CHECK_INTERVAL_MS);
        void check(registry, key);
      }, delay);
      get.addFinalizer(() => clearTimeout(timer));
    }).pipe(Atom.setIdleTTL(0)),
  );
}

export function createFleetUpdateMonitor(input: {
  readonly machines: Atom.Atom<ReadonlyArray<FleetUpdateMachine>>;
  readonly run: Atom.Atom<FleetUpdateRun | null>;
  readonly checkChannelRelease: AtomCommand<CliReleaseChannel, string, unknown>;
  readonly describeOutdatedServer: AtomCommand<
    EnvironmentId,
    { readonly serverVersion: string },
    unknown
  >;
  readonly outdatedVersions: Atom.Writable<ReadonlyMap<EnvironmentId, string>>;
}) {
  // The sheet clears its results on every manual check. Keep the last successful lookup
  // for the button so canceling a check or going offline cannot lose a known release.
  const versions = Atom.make<FleetReleaseCheckState["versions"]>({}).pipe(Atom.keepAlive);
  const recordRelease = (
    registry: AtomRegistry.AtomRegistry,
    channel: CliReleaseChannel,
    version: string,
  ) => registry.update(versions, (current) => ({ ...current, [channel]: version }));
  const checkRelease = periodicFleetCheck<CliReleaseChannel>(async (registry, channel) => {
    const result = await runAtomCommand(registry, input.checkChannelRelease, channel, {
      reportFailure: false,
    });
    if (result._tag === "Success") recordRelease(registry, channel, result.value);
  });
  const checkOutdated = periodicFleetCheck<EnvironmentId>(async (registry, id) => {
    const result = await runAtomCommand(registry, input.describeOutdatedServer, id, {
      reportFailure: false,
    });
    if (result._tag === "Success") {
      registry.update(input.outdatedVersions, (current) =>
        new Map(current).set(id, result.value.serverVersion),
      );
    }
  });
  const automatic = Atom.make((get) => {
    if (isFleetUpdateRunActive(get(input.run))) return;
    const machines = get(input.machines);
    for (const channel of collectFleetReleaseChannels(machines)) get(checkRelease(channel));
    for (const machine of machines) {
      if (machine.enabled && machine.outdated) get(checkOutdated(machine.environmentId));
    }
  }).pipe(Atom.setIdleTTL(0));

  // Provider advisories arrive with server config. A forced model rescan can start or
  // install providers, so it belongs only to the user's explicit check.
  const indicator = Atom.make((get) => {
    const plan = planFleetUpdate(get(input.machines), {
      ...EMPTY_FLEET_RELEASE_CHECK,
      versions: get(versions),
    });
    return fleetUpdateIndicator(get(input.run), plan.updatingRows.length > 0);
  });
  return { automatic, indicator, recordRelease };
}

export function formatFleetUpdateElapsed(ms: number, resolve: M = mSource): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return resolve(msg("<1m"));
  if (minutes < 60) return resolve(msg`${{ minutes }}m`);
  return resolve(msg`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m`);
}

export function fleetRunningThreadsWarning(
  summary: FleetRunningThreadsSummary,
  resolve: M = mSource,
): string | null {
  const { total, continuing, stopped } = summary;
  if (total <= 0) return null;
  if (stopped === 0) {
    return resolve(
      msg`${plural(
        { count: total },
        {
          one: part`${{ count: total }} running thread will be interrupted and can resume after the restart.`,
          other: part`${{ count: total }} running threads will be interrupted and can resume after the restart.`,
        },
      )}`,
    );
  }
  if (continuing === 0) {
    return resolve(
      msg`${plural(
        { count: total },
        {
          one: part`${{ count: total }} running thread will be interrupted.`,
          other: part`${{ count: total }} running threads will be interrupted.`,
        },
      )}`,
    );
  }
  const interrupted = resolve(
    msg`${plural(
      { count: total },
      {
        one: part`${{ count: total }} running thread will be interrupted.`,
        other: part`${{ count: total }} running threads will be interrupted.`,
      },
    )}`,
  );
  const resumable = resolve(
    msg`${plural(
      { count: continuing },
      {
        one: part`${{ count: continuing }} can resume after the restart.`,
        other: part`${{ count: continuing }} can resume after the restart.`,
      },
    )}`,
  );
  return `${interrupted} ${resumable}`;
}

export const FLEET_SERVER_KIND_LABELS: Record<"server" | "desktop-app", string | Msg> = {
  server: msg("Server"),
  "desktop-app": msg("Desktop app"),
};
