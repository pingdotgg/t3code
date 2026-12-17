import { getMessages, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { APP_VERSION } from "~/branding";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { npmReleaseAtom } from "~/state/npmRelease";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentUpdateStatesAtom, serverEnvironment } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  getProviderUpdateRunOutcome,
  type ProviderUpdateRunOutcome,
} from "../ProviderUpdateLaunchNotification.logic";
import { useProviderUpdates } from "../ProviderUpdatesAction";
import { canUpdateServer, type ServerUpdateOutcome, useServerUpdate } from "../ServerUpdateAction";
import {
  type ChannelSwitchRelease,
  closeFinishedUpdateRun,
  collectChannelSwitchTargets,
  collectRestartingMachines,
  collectServerUpdateTargets,
  collectUpdateEverythingResult,
  describeUpdateEverything,
  finishMachineProviders,
  machineProviderFailure,
  resolveFleetTargetVersion,
  runUpdateEverything,
  type UpdateRunMachine,
} from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  saveUpdateEverythingResult,
  setUpdateEverythingRun,
  settleUpdateRunMachine,
  showUpdateEverythingResult,
  waitForServerUpdateHandoff,
  waitForUpdateRestart,
} from "./updateEverythingRun";

const UPDATE_RESTART_DELAY_MS = 5_000;

/** Servers this desktop app runs; they update with it. */
export function isHostedByThisApp(
  environment: ReturnType<typeof useEnvironments>["environments"][number],
) {
  return (
    isElectron &&
    (environment.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(environment.entry.target))
  );
}

export type ReportLocalUpdateError = (title: string, description: string) => void;

const noRegistryLookupAtom = Atom.make(AsyncResult.initial<null>());

/**
 * A browser page is its primary server's own bundle and reloads with it, so that server may move to
 * the newest release on its track. `undefined` until the registry answers, `null` when it is current.
 */
export function useServedServerRelease(): string | null | undefined {
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const config = useAtomValue(serverEnvironment.configValueAtom(primaryEnvironmentId));
  const serverVersion = config?.environment.serverVersion ?? null;
  const registry = useAtomValue(
    !isElectron &&
      serverVersion !== null &&
      config?.managedPolicy === undefined &&
      cliReleaseChannelOf(serverVersion) !== "preview"
      ? npmReleaseAtom(desktopUpdateChannelOf(serverVersion))
      : noRegistryLookupAtom,
  );
  if (serverVersion === null || !AsyncResult.isSuccess(registry)) return undefined;
  const target = resolveFleetTargetVersion(serverVersion, registry.value?.version ?? null);
  return target === serverVersion ? null : target;
}

/**
 * `channelSwitch` makes the run move the fleet to that release's track instead of updating it.
 * `lookUpNewest` asks the registry for the newest release while the confirm dialog is open, so
 * servers get the build this app's download will resolve, not the one its last check found.
 */
export function useUpdateEverything(
  localUpdateVersion: string | null,
  channelSwitch?: ChannelSwitchRelease,
  lookUpNewest = false,
) {
  const { environments } = useEnvironments();
  const resolve = useMessages();
  const environmentIds = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const sessionStates = useAtomValue(environmentSessionStatesAtom(environmentIds));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(environmentIds));
  const machines = environments.map((environment, index) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    serverConfig: environment.serverConfig,
    connected: environment.connection.phase === "connected",
    connectionError: connectionErrorText(environment.connection, resolve),
    turnedOff: !environment.entry.enabled,
    hostedByThisApp: isHostedByThisApp(environment),
    canMaintain: canUpdateServer(sessionStates[index]!),
    updateState: updateStates[index]!,
  }));
  // Servers follow the registry only when this app updates in the same run, so they never move
  // ahead of it. Preview builds have no registry track. A managed fleet can install from an update
  // mirror that trails the registry, so it keeps the version this app found.
  const registry = useAtomValue(
    lookUpNewest &&
      localUpdateVersion !== null &&
      cliReleaseChannelOf(APP_VERSION) !== "preview" &&
      machines.every((machine) => machine.serverConfig?.managedPolicy === undefined)
      ? npmReleaseAtom(desktopUpdateChannelOf(APP_VERSION))
      : noRegistryLookupAtom,
  );
  const targetVersion = resolveFleetTargetVersion(
    localUpdateVersion ?? APP_VERSION,
    AsyncResult.isSuccess(registry) ? (registry.value?.version ?? null) : null,
  );
  // Only the server that served this page takes its registry release; a managed remote may
  // install from a mirror that does not have it.
  const servedRelease = useServedServerRelease();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const isServed = (machine: (typeof machines)[number]) =>
    typeof servedRelease === "string" && machine.environmentId === primaryEnvironmentId;
  const served = collectServerUpdateTargets(
    machines.filter(isServed),
    servedRelease ?? targetVersion,
    resolve,
  );
  const rest = collectServerUpdateTargets(
    machines.filter((machine) => !isServed(machine)),
    targetVersion,
    resolve,
  );
  const { targets: servers, skipped } = channelSwitch
    ? collectChannelSwitchTargets(machines, channelSwitch, resolve)
    : {
        targets: [...served.targets, ...rest.targets],
        skipped: [...served.skipped, ...rest.skipped],
      };
  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = servers.filter((server) => server.trackOnly !== true);
  const restarts = collectRestartingMachines(machines, moving, localUpdateVersion !== null);
  const providerUpdates = useProviderUpdates();
  // A track switch moves app and servers only; provider updates stay a separate choice.
  const providers = channelSwitch ? { machines: [], updateAll: async () => [] } : providerUpdates;
  const updateServer = useServerUpdate();
  const stageServerUpdate = useAtomCommand(serverEnvironment.stageServerUpdate, {
    reportFailure: false,
  });

  const view = describeUpdateEverything(
    {
      localVersion: localUpdateVersion,
      localMachines: machines.filter((machine) => machine.hostedByThisApp),
      servers: moving,
      skipped,
      providerMachines: providers.machines,
    },
    resolve,
  );

  return {
    hasUpdates: servers.length > 0 || providers.machines.length > 0,
    machines,
    ...view,
    restarts,
    run: async ({
      downloadLocal,
      resolveInstallVersion,
      installLocal,
    }: {
      downloadLocal?: (reportError: ReportLocalUpdateError) => Promise<string | null>;
      resolveInstallVersion?: (reportError: ReportLocalUpdateError) => Promise<string | null>;
      installLocal?: (reportError: ReportLocalUpdateError, version: string) => Promise<boolean>;
    }) => {
      const localFailures: Array<string> = [];
      const reportLocalError: ReportLocalUpdateError = (title, description) => {
        localFailures.push(`${title}: ${description}`);
      };
      const startedAt = Date.now();
      const machinesById = new Map<UpdateRunMachine["environmentId"], UpdateRunMachine>();
      for (const machine of providers.machines) {
        machinesById.set(machine.environmentId, {
          environmentId: machine.environmentId,
          label: machine.label,
          updatesProviders: true,
          server: null,
          handedOffVersion: null,
          startedAt,
          result: null,
          failure: null,
          providerFailure: null,
        });
      }
      for (const server of servers) {
        const existing = machinesById.get(server.environmentId);
        machinesById.set(server.environmentId, {
          environmentId: server.environmentId,
          label: server.serverLabel,
          updatesProviders: existing?.updatesProviders ?? false,
          server,
          handedOffVersion: null,
          startedAt,
          result: null,
          failure: null,
          providerFailure: null,
        });
      }
      const localVersion = installLocal ? localUpdateVersion : null;
      setUpdateEverythingRun(() => ({
        ...(channelSwitch ? { trackSwitch: true } : {}),
        localVersion,
        phase: "providers",
        restartAt: null,
        machines: Array.from(machinesById.values()),
      }));
      const providerResults = new Map<
        UpdateRunMachine["environmentId"],
        { outcomes: ProviderUpdateRunOutcome[]; failure: string | null }
      >();
      const finishedServers: Array<{ label: string; outcome: ServerUpdateOutcome }> = [];
      try {
        const outcome = await runUpdateEverything({
          prepareLocal: () =>
            downloadLocal ? downloadLocal(reportLocalError) : Promise.resolve(localVersion),
          updateProviders: async () => {
            await providers.updateAll({
              quiet: true,
              onMachineFinished(environmentId, completed) {
                const batch = completed.map((run) => getProviderUpdateRunOutcome(run, resolve));
                const failure = machineProviderFailure(batch, resolve);
                providerResults.set(environmentId, { outcomes: batch, failure });
                setUpdateEverythingRun(
                  (run) =>
                    run && {
                      ...run,
                      machines: run.machines.map((machine) =>
                        machine.environmentId === environmentId
                          ? finishMachineProviders(machine, failure)
                          : machine,
                      ),
                    },
                );
              },
            });
            const serversStartedAt = Date.now();
            setUpdateEverythingRun(
              (run) =>
                run && {
                  ...run,
                  phase: "servers",
                  machines: run.machines.map((machine) =>
                    machine.server === null ? machine : { ...machine, startedAt: serversStartedAt },
                  ),
                },
            );
            return providers.machines.flatMap(
              ({ environmentId }) => providerResults.get(environmentId)?.outcomes ?? [],
            );
          },
          ...(providers.machines.length > 0
            ? {
                stageServers: () =>
                  new Map(
                    servers
                      .filter(
                        (server) =>
                          machines.find((machine) => machine.environmentId === server.environmentId)
                            ?.serverConfig?.environment.capabilities.serverUpdateStaging === true,
                      )
                      .map((server) => [
                        server.environmentId,
                        stageServerUpdate({
                          environmentId: server.environmentId,
                          input: { targetVersion: server.targetVersion, stageOnly: true },
                        }),
                      ]),
                  ),
              }
            : {}),
          updateServers: async (staged) => {
            const runs = servers.map(async (server) => {
              await staged.get(server.environmentId);
              const serverOutcome = await updateServer(server, { quiet: true });
              const providerFailure = providerResults.get(server.environmentId)?.failure ?? null;
              settleUpdateRunMachine(
                server.environmentId,
                serverOutcome.status === "failed" ? serverOutcome.message : providerFailure,
                {
                  serverUpdated: serverOutcome.status !== "failed",
                  providerFailure,
                },
              );
              const finished = { label: server.serverLabel, outcome: serverOutcome };
              finishedServers.push(finished);
              return finished;
            });
            await Promise.all(
              servers.map((server, index) =>
                waitForServerUpdateHandoff(server.environmentId, runs[index]!),
              ),
            );
            return runs;
          },
        });
        const result = (finished: ReadonlyArray<{ label: string; outcome: ServerUpdateOutcome }>) =>
          collectUpdateEverythingResult(
            {
              localVersion: null,
              localFailures,
              servers: finished,
              providers: outcome.providers,
            },
            resolve,
          );
        if (
          outcome.localVersion !== null &&
          installLocal &&
          (await waitForUpdateRestart(UPDATE_RESTART_DELAY_MS))
        ) {
          setUpdateEverythingRun((run) => run && { ...run, phase: "installing", restartAt: null });
          const version = resolveInstallVersion
            ? await resolveInstallVersion(reportLocalError)
            : outcome.localVersion;
          if (version !== null) {
            saveUpdateEverythingResult({ ...result(finishedServers), localVersion: version });
            if (await installLocal(reportLocalError, version)) return;
            clearSavedUpdateEverythingResult();
          }
        }
        setUpdateEverythingRun(
          (run) =>
            run &&
            closeFinishedUpdateRun({
              ...run,
              phase: "servers",
              restartAt: null,
              localVersion: null,
            }),
        );
        showUpdateEverythingResult(result(await Promise.all(outcome.servers)), await getMessages());
      } catch (error) {
        setUpdateEverythingRun(() => null);
        throw error;
      }
    },
  };
}
