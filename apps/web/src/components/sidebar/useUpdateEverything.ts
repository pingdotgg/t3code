import { getMessages, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { connectionErrorText } from "@t3tools/client-runtime/connection";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { APP_VERSION } from "~/branding";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { npmReleaseAtom } from "~/state/npmRelease";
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
import { useGT } from "gt-react";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  checkMachineTools,
  MACHINE_TOOL_LABELS,
  updateMachineTools,
  useMachineToolUpdates,
} from "@t3tools/tasks-web/machineTools";
import { useEffect } from "react";
import { SERVER_UP_TO_DATE_NOTE, useIsServerStillUpToDate } from "~/serverUpToDate/serverUpToDate";
import {
  BOOT_SERVICE_RELEASE_BUILDING_NOTE,
  useBootServiceReleaseAvailability,
} from "~/serverUpToDate/bootServiceReleaseAvailability";
import type { ServerUpdateTarget } from "../ServerUpdateAction";
import type { SkippedMachine } from "./updateEverything.logic";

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
 * `channelSwitch` makes the run move the fleet to that release's track instead of updating it.
 * `lookUpNewest` asks the registry for the newest release while the confirm dialog is open, so
 * servers get the build this app's download will resolve, not the one its last check found.
 */
export function useUpdateEverything(
  localUpdateVersion: string | null,
  channelSwitch?: ChannelSwitchRelease,
  lookUpNewest = false,
) {
  const gt = useGT();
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
  const { targets: candidateServers, skipped: unreachable } = channelSwitch
    ? collectChannelSwitchTargets(machines, channelSwitch, resolve)
    : collectServerUpdateTargets(machines, targetVersion, resolve);
  // Cue: a boot-service host (the VPS) installs Cue builds from its own release mirror.
  // Other servers install `t3` from npm, which Cue does not publish.
  const isStillUpToDate = useIsServerStillUpToDate();
  const stillUpToDate = (server: ServerUpdateTarget) =>
    channelSwitch === undefined && isStillUpToDate(server);
  const bootServiceReleaseAvailability = useBootServiceReleaseAvailability(
    channelSwitch === undefined
      ? candidateServers
          .filter((server) => server.selfUpdate === "boot-service" && !stillUpToDate(server))
          .map((server) => server.targetVersion)
      : [],
  );
  const releaseStillBuilding = (server: ServerUpdateTarget) =>
    channelSwitch === undefined &&
    server.selfUpdate === "boot-service" &&
    bootServiceReleaseAvailability(server.targetVersion) === "pending";
  const servers = candidateServers.filter(
    (server) =>
      (server.selfUpdate === "desktop-managed" || server.selfUpdate === "boot-service") &&
      !stillUpToDate(server) &&
      !releaseStillBuilding(server),
  );
  const skipped: ReadonlyArray<SkippedMachine> = [
    ...unreachable,
    ...candidateServers
      .filter((server) => !servers.includes(server))
      .map((server) => ({
        environmentId: server.environmentId,
        label: server.serverLabel,
        reason: stillUpToDate(server)
          ? resolve(SERVER_UP_TO_DATE_NOTE)
          : releaseStillBuilding(server)
            ? resolve(BOOT_SERVICE_RELEASE_BUILDING_NOTE)
            : gt`Update it on that machine`,
      })),
  ];
  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = servers.filter((server) => server.trackOnly !== true);
  const restarts = collectRestartingMachines(machines, moving, localUpdateVersion !== null);
  const providerUpdates = useProviderUpdates();
  // A track switch moves app and servers only; provider updates stay a separate choice.
  const providers = channelSwitch ? { machines: [], updateAll: async () => [] } : providerUpdates;
  const connectedKey = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId)
    .join(",");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks each newly connected machine which of gh, node and pnpm are behind
  useEffect(() => {
    if (connectedKey === "") return;
    void checkMachineTools(
      connectedKey.split(",") as Array<(typeof environments)[number]["environmentId"]>,
    );
  }, [connectedKey]);
  const toolsByEnvironment = useMachineToolUpdates();
  // Cue: gh, node and pnpm update with the providers on each machine.
  const toolMachines = channelSwitch
    ? []
    : environments.flatMap((environment) => {
        const tools = (toolsByEnvironment.get(environment.environmentId) ?? []).filter(
          (tool) => tool.updateAvailable,
        );
        return environment.connection.phase === "connected" && tools.length > 0
          ? [{ environmentId: environment.environmentId, label: environment.label, tools }]
          : [];
      });
  const updateTools = () =>
    Promise.all(
      toolMachines.map(async (machine) => {
        const result = await updateMachineTools(
          machine.environmentId,
          machine.tools.map((tool) => tool.name),
        ).catch((error: unknown) => ({
          results: [
            {
              name: machine.tools[0]!.name,
              ok: false,
              version: null,
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        }));
        const failed = result.results.filter((entry) => !entry.ok);
        return {
          environmentId: machine.environmentId,
          failure:
            failed.length === 0
              ? null
              : failed
                  .map((entry) => `${MACHINE_TOOL_LABELS[entry.name]}: ${entry.message ?? ""}`)
                  .join("; "),
        };
      }),
    );
  // Cue: a machine's tool updates list as its providers do, by tool name.
  const providerMachineRows = new Map<
    (typeof environments)[number]["environmentId"],
    {
      environmentId: (typeof environments)[number]["environmentId"];
      label: string;
      candidates: Array<{ readonly driver: ProviderDriverKind }>;
    }
  >();
  for (const machine of providers.machines) {
    providerMachineRows.set(machine.environmentId, {
      environmentId: machine.environmentId,
      label: machine.label,
      candidates: [...machine.candidates],
    });
  }
  for (const machine of toolMachines) {
    const row = providerMachineRows.get(machine.environmentId) ?? {
      environmentId: machine.environmentId,
      label: machine.label,
      candidates: [],
    };
    row.candidates.push(
      ...machine.tools.map((tool) => ({ driver: ProviderDriverKind.make(tool.name) })),
    );
    providerMachineRows.set(machine.environmentId, row);
  }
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
      providerMachines: Array.from(providerMachineRows.values()),
    },
    resolve,
  );

  return {
    hasUpdates: servers.length > 0 || providerMachineRows.size > 0,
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
      for (const machine of providerMachineRows.values()) {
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
          prepareLocal: () =>
            downloadLocal ? downloadLocal(reportLocalError) : Promise.resolve(localVersion),
          providerMachineIds,
          updateProviders: async (notifyMachineFinished) => {
            const toolMachinesById = new Set(toolMachines.map((machine) => machine.environmentId));
            const finishMachine = (
              environmentId: UpdateRunMachine["environmentId"],
              failure: string | null,
            ) => {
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
            };
            const [, toolRuns] = await Promise.all([
              providers.updateAll({
                quiet: true,
                onMachineFinished(environmentId, completed) {
                  const batch = completed.map((run) => getProviderUpdateRunOutcome(run, resolve));
                  const failure = machineProviderFailure(batch, resolve);
                  providerResults.set(environmentId, { outcomes: batch, failure });
                  if (!toolMachinesById.has(environmentId)) {
                    finishMachine(environmentId, failure);
                  }
                },
              }),
              updateTools(),
            ]);
            for (const toolRun of toolRuns) {
              const existing = providerResults.get(toolRun.environmentId);
              const combinedFailure =
                [existing?.failure ?? null, toolRun.failure]
                  .filter((value): value is string => value !== null)
                  .join("; ") || null;
              providerResults.set(toolRun.environmentId, {
                outcomes: existing?.outcomes ?? [],
                failure: combinedFailure,
              });
              finishMachine(toolRun.environmentId, combinedFailure);
            }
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
              phase: "updating",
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
