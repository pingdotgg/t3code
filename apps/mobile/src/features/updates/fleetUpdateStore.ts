import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  collectFleetReleaseChannels,
  createFleetUpdateMonitor,
  createFleetUpdateRun,
  EMPTY_FLEET_RELEASE_CHECK,
  fetchLatestChannelRelease,
  isFleetUpdateRunActive,
  isServerAtTargetVersion,
  planFleetUpdate,
  resolveFleetRunMachineStatus,
  type FleetReleaseCheckState,
  type FleetServerUpdateTarget,
  type FleetUpdateIndicator,
  type FleetUpdateMachine,
  type FleetUpdatePlan,
  type FleetUpdateRun,
  type FleetUpdateRunMachine,
  type FleetUpdateRunMachineStatus,
} from "@t3tools/client-runtime/fleet-update";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  createRuntimeCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
} from "@t3tools/contracts";
import type { CliReleaseChannel } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/forkMessages";
import { useAppForeground } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { phoneServerSettingsAtom } from "../../state/phone-server-settings";
import { updatePhoneClaude } from "../phone/phone-provider";
import { environmentPresentations } from "../../state/presentation";
import {
  describeOutdatedServer,
  serverEnvironment,
  updateOutdatedServer,
} from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";

const outdatedServerVersionsAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fleet-update-outdated-versions"),
);

const fleetReleaseCheckAtom = Atom.make<FleetReleaseCheckState>(EMPTY_FLEET_RELEASE_CHECK).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fleet-update-release-check"),
);

const fleetCheckingAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fleet-update-checking"),
);

const fleetUpdateRunAtom = Atom.make<FleetUpdateRun | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fleet-update-run"),
);

const fleetMachineSnapshotsAtom = Atom.make((get) => {
  const presentations = [...get(environmentPresentations.presentationsAtom).values()];
  const outdatedVersions = get(outdatedServerVersionsAtom);
  return presentations.map((presentation) => {
    const environmentId = presentation.entry.target.environmentId;
    const enabled = presentation.entry.enabled;
    const connected = enabled && presentation.connection.phase === "connected";
    // The Android app owns the fork's server releases. Fleet updates still manage its agents.
    const phone = environmentId === get(phoneServerSettingsAtom)?.environmentId;
    const outdated = !phone && presentation.entry.serverUpdateRequired === true;
    const serverConfig = get(serverEnvironment.configValueAtom(environmentId));
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const updateState = get(serverEnvironment.updateStateAtom(environmentId));
    return {
      environmentId,
      label: serverConfig?.environment.label ?? presentation.entry.target.label,
      enabled,
      connected,
      connection: presentation.connection,
      outdated,
      serverVersion: phone
        ? null
        : (serverConfig?.environment.serverVersion ?? outdatedVersions.get(environmentId) ?? null),
      serverConfig,
      canMaintain: connected && sessionHasScope(session, AuthEnvironmentMaintainScope),
      canManageProviders: connected && sessionHasScope(session, AuthProvidersManageScope),
      canReadProviders: connected && sessionHasScope(session, AuthOrchestrationReadScope),
      updateState,
    };
  });
}).pipe(Atom.withLabel("mobile:fleet-update-machines"));

export function useFleetUpdateRun(): FleetUpdateRun | null {
  return useAtomValue(fleetUpdateRunAtom);
}

const checkChannelRelease = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:fleet-update:check-channel-release",
  concurrency: { mode: "singleFlight", key: (channel: CliReleaseChannel) => channel },
  execute: (channel: CliReleaseChannel) =>
    fetchLatestChannelRelease(channel, m).pipe(Effect.timeout("20 seconds")),
});

const monitor = createFleetUpdateMonitor({
  machines: fleetMachineSnapshotsAtom,
  run: fleetUpdateRunAtom,
  checkChannelRelease,
  describeOutdatedServer,
  outdatedVersions: outdatedServerVersionsAtom,
});
const inactive = Atom.make(undefined);

export function useFleetUpdateIndicator(): FleetUpdateIndicator {
  useAtomMount(useAppForeground() ? monitor.automatic : inactive);
  return useAtomValue(monitor.indicator);
}

export function useFleetUpdatePlan(): {
  readonly plan: FleetUpdatePlan;
  readonly checking: boolean;
  readonly machineCount: number;
} {
  const resolve = useMessages();
  const snapshots = useAtomValue(fleetMachineSnapshotsAtom);
  const releases = useAtomValue(fleetReleaseCheckAtom);
  const checking = useAtomValue(fleetCheckingAtom);
  const threadShells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const runningByEnv = new Map<EnvironmentId, number>();
  for (const thread of threadShells) {
    if (threadRuntimeIsActive(thread.runtime)) {
      runningByEnv.set(thread.environmentId, (runningByEnv.get(thread.environmentId) ?? 0) + 1);
    }
  }
  const machines: ReadonlyArray<FleetUpdateMachine> = snapshots.map((snapshot) => ({
    environmentId: snapshot.environmentId,
    label: snapshot.label,
    enabled: snapshot.enabled,
    connected: snapshot.connected,
    connectionError: connectionErrorText(snapshot.connection, resolve),
    outdated: snapshot.outdated,
    serverVersion: snapshot.serverVersion,
    serverConfig: snapshot.serverConfig,
    canMaintain: snapshot.canMaintain,
    canManageProviders: snapshot.canManageProviders,
    updateState: snapshot.updateState,
    runningThreadCount: runningByEnv.get(snapshot.environmentId) ?? 0,
  }));
  return {
    plan: planFleetUpdate(machines, releases, resolve),
    checking,
    machineCount: machines.length,
  };
}

interface FleetRunMachineView {
  readonly machine: FleetUpdateRunMachine;
  readonly status: FleetUpdateRunMachineStatus;
}

export function useFleetRunMachineViews(run: FleetUpdateRun): ReadonlyArray<FleetRunMachineView> {
  const snapshots = useAtomValue(fleetMachineSnapshotsAtom);
  const updateStateByEnv = new Map(
    snapshots.map((snapshot) => [snapshot.environmentId, snapshot.updateState] as const),
  );
  return run.machines.map((machine) => ({
    machine,
    status: resolveFleetRunMachineStatus(
      machine,
      run.phase,
      updateStateByEnv.get(machine.environmentId) ?? { status: "idle" },
    ),
  }));
}

let activeCheckToken = 0;

function formatCheckFailure(error: unknown): string {
  if (error instanceof Error) {
    return errorDisplayMessage(error, m) ?? error.message;
  }
  return thrownErrorMessage(error, m) ?? m(msg("Could not check for updates."));
}

/**
 * Checks every environment in the fleet for T3 Code and provider updates.
 * Deduplicates GitHub release lookups per channel and refreshes provider advisories in parallel.
 */
export async function checkFleetUpdates(): Promise<void> {
  const token = ++activeCheckToken;
  const isCurrent = () => activeCheckToken === token;

  appAtomRegistry.set(fleetCheckingAtom, true);
  // Keep previous channel versions cleared on explicit re-check so stale errors disappear.
  appAtomRegistry.set(fleetReleaseCheckAtom, EMPTY_FLEET_RELEASE_CHECK);

  try {
    const snapshots = appAtomRegistry.get(fleetMachineSnapshotsAtom);
    const checkedChannels = new Set<CliReleaseChannel>();
    const channelPromises: Array<Promise<void>> = [];

    const scheduleChannelCheck = (channel: CliReleaseChannel) => {
      if (checkedChannels.has(channel)) return;
      checkedChannels.add(channel);
      channelPromises.push(
        runAtomCommand(appAtomRegistry, checkChannelRelease, channel, {
          reportFailure: false,
        }).then((result) => {
          if (!isCurrent()) return;
          if (result._tag === "Success") {
            monitor.recordRelease(appAtomRegistry, channel, result.value);
            appAtomRegistry.update(fleetReleaseCheckAtom, (current) => ({
              ...current,
              versions: { ...current.versions, [channel]: result.value },
            }));
            return;
          }
          if (isAtomCommandInterrupted(result)) return;
          const failure = squashAtomCommandFailure(result);
          appAtomRegistry.update(fleetReleaseCheckAtom, (current) => ({
            ...current,
            errors: { ...current.errors, [channel]: formatCheckFailure(failure) },
          }));
        }),
      );
    };

    for (const channel of collectFleetReleaseChannels(snapshots)) {
      scheduleChannelCheck(channel);
    }

    const outdatedChecks = snapshots
      .filter((snapshot) => snapshot.enabled && snapshot.outdated)
      .map(async (snapshot) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          describeOutdatedServer,
          snapshot.environmentId,
          { reportFailure: false },
        );
        if (!isCurrent()) return;
        if (result._tag === "Success") {
          const version = result.value.serverVersion;
          appAtomRegistry.update(outdatedServerVersionsAtom, (current) => {
            const next = new Map(current);
            next.set(snapshot.environmentId, version);
            return next;
          });
          for (const channel of collectFleetReleaseChannels([
            {
              enabled: true,
              connected: false,
              outdated: true,
              serverVersion: version,
            },
          ])) {
            scheduleChannelCheck(channel);
          }
          return;
        }
        if (isAtomCommandInterrupted(result)) return;
        const failure = squashAtomCommandFailure(result);
        appAtomRegistry.update(fleetReleaseCheckAtom, (current) => {
          const next = new Map(current.outdatedErrors);
          next.set(snapshot.environmentId, formatCheckFailure(failure));
          return { ...current, outdatedErrors: next };
        });
      });

    const providerChecks = snapshots
      .filter(
        (snapshot) =>
          snapshot.connected && (snapshot.canManageProviders || snapshot.canReadProviders),
      )
      .map((snapshot) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.refreshProviders,
          { environmentId: snapshot.environmentId, input: { refreshModels: true } },
          { reportFailure: false },
        ),
      );

    await Promise.allSettled([...outdatedChecks, ...providerChecks]);
    await Promise.allSettled(channelPromises);
  } finally {
    if (activeCheckToken === token) {
      appAtomRegistry.set(fleetCheckingAtom, false);
    }
  }
}

export function cancelFleetUpdateCheck(): void {
  activeCheckToken += 1;
  appAtomRegistry.set(fleetCheckingAtom, false);
}

function settleRunMachine(
  environmentId: EnvironmentId,
  failure: string | null,
  options?: { readonly serverUpdated?: boolean; readonly providerFailure?: string | null },
): void {
  appAtomRegistry.update(fleetUpdateRunAtom, (run) =>
    run === null
      ? null
      : {
          ...run,
          machines: run.machines.map((machine) =>
            machine.environmentId === environmentId
              ? {
                  ...machine,
                  result: failure === null ? ("done" as const) : ("failed" as const),
                  failure,
                  ...(options?.serverUpdated ? { server: null } : {}),
                  ...(options?.providerFailure === undefined
                    ? {}
                    : { providerFailure: options.providerFailure }),
                }
              : machine,
          ),
        },
  );
}

async function runSingleServerTarget(
  target: FleetServerUpdateTarget,
): Promise<
  { readonly status: "updated" } | { readonly status: "failed"; readonly message: string }
> {
  const result = target.outdated
    ? await runAtomCommand(
        appAtomRegistry,
        updateOutdatedServer,
        {
          environmentId: target.environmentId,
          input: { targetVersion: target.targetVersion },
          fromVersion: target.fromVersion,
        },
        { reportFailure: false },
      )
    : await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateServer,
        {
          environmentId: target.environmentId,
          input: { targetVersion: target.targetVersion },
        },
        { reportFailure: false },
      );

  if (result._tag === "Success") return { status: "updated" };
  if (isAtomCommandInterrupted(result)) {
    return { status: "failed", message: m(msg("Server update interrupted.")) };
  }
  const error = squashAtomCommandFailure(result);
  const message =
    error instanceof Error
      ? (errorDisplayMessage(error, m) ?? error.message)
      : (thrownErrorMessage(error, m) ?? m(msg("Server update failed.")));
  return { status: "failed", message };
}

/**
 * Runs provider updates first (while staging eligible server updates in parallel),
 * then updates all target servers in parallel. Continues in the background if the sheet closes.
 */
export async function startFleetUpdate(plan: FleetUpdatePlan): Promise<void> {
  if (isFleetUpdateRunActive(appAtomRegistry.get(fleetUpdateRunAtom))) return;
  if (plan.serverTargets.length === 0 && plan.providerMachines.length === 0) return;

  const startedAt = Date.now();
  const initialRun = createFleetUpdateRun(plan, startedAt);
  appAtomRegistry.set(fleetUpdateRunAtom, initialRun);

  const staged = new Map<EnvironmentId, Promise<unknown>>();
  if (plan.providerMachines.length > 0) {
    for (const target of plan.serverTargets) {
      if (!target.supportsStaging || target.outdated) continue;
      staged.set(
        target.environmentId,
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.stageServerUpdate,
          {
            environmentId: target.environmentId,
            input: { targetVersion: target.targetVersion, stageOnly: true },
          },
          { reportFailure: false },
        ).catch(() => undefined),
      );
    }
  }

  const providerFailures = new Map<EnvironmentId, string>();
  if (plan.providerMachines.length > 0) {
    await Promise.all(
      plan.providerMachines.map(async (machine) => {
        const errors: string[] = [];
        await Promise.all(
          machine.candidates.map(async (candidate) => {
            const providerName = PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.displayName;
            try {
              if (await updatePhoneClaude(machine.environmentId, candidate)) return;
            } catch (error) {
              errors.push(`${providerName}: ${formatCheckFailure(error)}`);
              return;
            }
            const result = await runAtomCommand(
              appAtomRegistry,
              serverEnvironment.updateProvider,
              {
                environmentId: machine.environmentId,
                input: { provider: candidate.driver, instanceId: candidate.instanceId },
              },
              { reportFailure: false },
            );
            if (result._tag === "Failure") {
              if (isAtomCommandInterrupted(result)) {
                errors.push(`${providerName}: ${m(msg("Provider update interrupted"))}`);
                return;
              }
              const error = squashAtomCommandFailure(result);
              errors.push(
                `${providerName}: ${
                  (error instanceof Error
                    ? (errorDisplayMessage(error, m) ?? error.message)
                    : thrownErrorMessage(error, m)) ?? m(msg("Provider update failed."))
                }`,
              );
              return;
            }
            const updated = result.value.providers.find(
              (provider) => provider.instanceId === candidate.instanceId,
            );
            if (updated?.updateState?.status !== "succeeded") {
              errors.push(
                `${providerName}: ${
                  updated?.updateState?.message ?? m(msg("Provider update did not finish."))
                }`,
              );
            }
          }),
        );
        const combined = errors.length > 0 ? errors.join("\n") : null;
        if (combined !== null) {
          providerFailures.set(machine.environmentId, combined);
        }
        const hasServerUpdate = plan.serverTargets.some(
          (target) => target.environmentId === machine.environmentId,
        );
        if (!hasServerUpdate) {
          settleRunMachine(machine.environmentId, combined, { providerFailure: combined });
        }
      }),
    );
  }

  const serversStartedAt = Date.now();
  appAtomRegistry.update(fleetUpdateRunAtom, (run) =>
    run === null
      ? null
      : {
          ...run,
          phase: "servers" as const,
          machines: run.machines.map((machine) =>
            machine.server === null ? machine : { ...machine, startedAt: serversStartedAt },
          ),
        },
  );

  await Promise.all(
    plan.serverTargets.map(async (target) => {
      await staged.get(target.environmentId);
      const outcome = await runSingleServerTarget(target);
      const providerFailure = providerFailures.get(target.environmentId) ?? null;
      const failure = outcome.status === "failed" ? outcome.message : providerFailure;
      settleRunMachine(target.environmentId, failure, {
        serverUpdated: outcome.status === "updated",
        providerFailure,
      });
    }),
  );

  appAtomRegistry.update(fleetUpdateRunAtom, (run) =>
    run === null ? null : { ...run, phase: "done" as const },
  );
}

export async function retryFailedFleetUpdates(): Promise<void> {
  const run = appAtomRegistry.get(fleetUpdateRunAtom);
  if (run === null || isFleetUpdateRunActive(run)) return;
  const failed = run.machines.flatMap((machine) =>
    machine.result === "failed" && machine.server !== null
      ? [{ target: machine.server, providerFailure: machine.providerFailure }]
      : [],
  );
  if (failed.length === 0) return;

  // The host rejects a same-version update; a server that already came back on the target is done.
  const targets: Array<{
    readonly target: FleetServerUpdateTarget;
    readonly providerFailure: string | null;
  }> = [];
  for (const entry of failed) {
    const config = appAtomRegistry.get(
      serverEnvironment.configValueAtom(entry.target.environmentId),
    );
    if (isServerAtTargetVersion(config?.environment.serverVersion, entry.target.targetVersion)) {
      settleRunMachine(entry.target.environmentId, entry.providerFailure, { serverUpdated: true });
    } else {
      targets.push(entry);
    }
  }
  if (targets.length === 0) return;

  const retriedIds = new Set(targets.map(({ target }) => target.environmentId));
  const startedAt = Date.now();
  appAtomRegistry.update(fleetUpdateRunAtom, (current) =>
    current === null
      ? null
      : {
          ...current,
          phase: "servers" as const,
          machines: current.machines.map((machine) =>
            retriedIds.has(machine.environmentId)
              ? { ...machine, result: null, failure: null, startedAt }
              : machine,
          ),
        },
  );

  await Promise.all(
    targets.map(async ({ target, providerFailure }) => {
      const outcome = await runSingleServerTarget(target);
      const failure = outcome.status === "failed" ? outcome.message : providerFailure;
      settleRunMachine(target.environmentId, failure, {
        serverUpdated: outcome.status === "updated",
      });
    }),
  );

  appAtomRegistry.update(fleetUpdateRunAtom, (current) =>
    current === null ? null : { ...current, phase: "done" as const },
  );
}

export function dismissFleetUpdateRun(expectedRun?: FleetUpdateRun): void {
  const run = appAtomRegistry.get(fleetUpdateRunAtom);
  if (run === null || isFleetUpdateRunActive(run)) return;
  if (expectedRun !== undefined && run !== expectedRun) return;
  appAtomRegistry.set(fleetUpdateRunAtom, null);
}
