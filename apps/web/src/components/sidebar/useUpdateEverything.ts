import { useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";

import { APP_VERSION } from "~/branding";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentUpdateStatesAtom, serverEnvironment } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  getProviderUpdateRunOutcome,
  type ProviderUpdateRunOutcome,
} from "@t3tools/client-runtime/provider-update-all";
import { useProviderUpdates } from "../ProviderUpdatesAction";
import { canUpdateServer, type ServerUpdateOutcome, useServerUpdate } from "../ServerUpdateAction";
import {
  closeFinishedUpdateRun,
  collectRestartingMachines,
  collectServerUpdateTargets,
  collectUpdateEverythingResult,
  describeUpdateEverything,
  finishMachineProviders,
  machineProviderFailure,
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
function isHostedByThisApp(
  environment: ReturnType<typeof useEnvironments>["environments"][number],
) {
  return (
    isElectron &&
    (environment.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(environment.entry.target))
  );
}

export type ReportLocalUpdateError = (title: string, description: string) => void;

export function useUpdateEverything(
  localUpdateVersion: string | null,
  options: { readonly manualInstaller?: boolean } = {},
) {
  const manualInstaller = options.manualInstaller === true;
  const targetVersion = localUpdateVersion ?? APP_VERSION;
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
  const { targets: servers, skipped } = collectServerUpdateTargets(
    machines,
    targetVersion,
    resolve,
  );
  const restarts = collectRestartingMachines(
    machines,
    servers,
    localUpdateVersion !== null && !manualInstaller,
  );
  const providers = useProviderUpdates();
  const updateServer = useServerUpdate();
  const stageServerUpdate = useAtomCommand(serverEnvironment.stageServerUpdate, {
    reportFailure: false,
  });

  const view = describeUpdateEverything(
    {
      localVersion: localUpdateVersion,
      localMachines: machines.filter((machine) => machine.hostedByThisApp),
      servers,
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
      installLocal,
    }: {
      downloadLocal?: (reportError: ReportLocalUpdateError) => Promise<boolean>;
      installLocal?: (reportError: ReportLocalUpdateError) => Promise<boolean>;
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
        localVersion,
        phase: "updating",
        restartAt: null,
        machines: Array.from(machinesById.values()),
      }));
      const providerMachineIds = providers.machines.map(({ environmentId }) => environmentId);
      const providerMachineIdSet = new Set(providerMachineIds);
      const stageableServers = servers.filter(
        (server) =>
          providerMachineIdSet.has(server.environmentId) &&
          machines.find((machine) => machine.environmentId === server.environmentId)?.serverConfig
            ?.environment.capabilities.serverUpdateStaging === true,
      );
      const providerResults = new Map<
        UpdateRunMachine["environmentId"],
        { outcomes: ProviderUpdateRunOutcome[]; failure: string | null }
      >();
      const finishedServers: Array<{ label: string; outcome: ServerUpdateOutcome }> = [];
      try {
        const outcome = await runUpdateEverything({
          ...(downloadLocal ? { downloadLocal: () => downloadLocal(reportLocalError) } : {}),
          providerMachineIds,
          updateProviders: async (notifyMachineFinished) => {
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
                notifyMachineFinished(environmentId);
              },
            });
            return providers.machines.flatMap(
              ({ environmentId }) => providerResults.get(environmentId)?.outcomes ?? [],
            );
          },
          ...(stageableServers.length > 0
            ? {
                stageServers: () =>
                  new Map(
                    stageableServers.map((server) => [
                      server.environmentId,
                      stageServerUpdate({
                        environmentId: server.environmentId,
                        input: { targetVersion: server.targetVersion, stageOnly: true },
                      }),
                    ]),
                  ),
              }
            : {}),
          servers,
          updateServer: async (server) => {
            const serverStartedAt = Date.now();
            setUpdateEverythingRun(
              (run) =>
                run && {
                  ...run,
                  machines: run.machines.map((machine) =>
                    machine.environmentId === server.environmentId
                      ? { ...machine, startedAt: serverStartedAt }
                      : machine,
                  ),
                },
            );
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
          },
          waitForServerHandoff: (server, finished) =>
            waitForServerUpdateHandoff(server.environmentId, finished),
        });
        const result = (finished: ReadonlyArray<{ label: string; outcome: ServerUpdateOutcome }>) =>
          collectUpdateEverythingResult({
            localVersion: null,
            localFailures,
            servers: finished,
            providers: outcome.providers,
          });
        if (outcome.localReady && installLocal) {
          if (manualInstaller) {
            await installLocal(reportLocalError);
          } else if (await waitForUpdateRestart(UPDATE_RESTART_DELAY_MS)) {
            setUpdateEverythingRun(
              (run) => run && { ...run, phase: "installing", restartAt: null },
            );
            saveUpdateEverythingResult({ ...result(finishedServers), localVersion });
            if (await installLocal(reportLocalError)) return;
            clearSavedUpdateEverythingResult();
          }
        }
        setUpdateEverythingRun(
          (run) =>
            run &&
            closeFinishedUpdateRun({
              ...run,
              phase: "updating",
              restartAt: null,
              localVersion: null,
            }),
        );
        showUpdateEverythingResult(result(await Promise.all(outcome.servers)));
      } catch (error) {
        setUpdateEverythingRun(() => null);
        throw error;
      }
    },
  };
}
