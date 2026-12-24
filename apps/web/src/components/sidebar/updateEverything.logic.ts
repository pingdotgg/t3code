import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import {
  type EnvironmentId,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ServerConfig,
} from "@t3tools/contracts";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { msg } from "gt-react";

import { getActiveLocale, m, type MessageResolver } from "~/i18n/messages";
import {
  resolveServerSelfUpdateCapability,
  resolveVersionMismatch,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import {
  countUpdatedProviders,
  type ProviderUpdateRunOutcome,
} from "@t3tools/client-runtime/provider-update-all";
import type { ServerUpdateOutcome, ServerUpdateTarget } from "../ServerUpdateAction";

export interface UpdateEverythingMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: {
    readonly environment: ServerConfig["environment"];
    readonly settings: Pick<ServerConfig["settings"], "continueThreadsAfterServerUpdate">;
    readonly managedPolicy?: ServerConfig["managedPolicy"];
  } | null;
  readonly connected: boolean;
  /** Why the connection is down, when it says, in the active language. */
  readonly connectionError?: string | null;
  /** The saved connection is switched off in Settings, so it never connects. */
  readonly turnedOff?: boolean;
  readonly hostedByThisApp: boolean;
  readonly canMaintain: boolean;
  readonly updateState: ServerUpdateState;
}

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

// Desktop servers without the desktop control fd (older apps, WSL backends: wsl.exe cannot pass
// fds) cannot be updated from here, and their desktop app is not necessarily the stale part.
const UPDATE_ON_THAT_MACHINE = msg("update AgentVela on that machine");

/** Skip current and app-hosted servers; the latter update with the app and would relaunch mid-run.
 * Desktop-managed servers use their own feed. Each server's updater checks that it can install the
 * release before it restarts, so no registry precheck runs here. */
export function collectServerUpdateTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  targetVersion: string,
  resolve: MessageResolver = m,
): {
  readonly targets: ServerUpdateTarget[];
  readonly skipped: SkippedMachine[];
} {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    if (
      config !== null &&
      resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
    ) {
      continue;
    }
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const unavailable = unavailableReason(machine, resolve);
    if (config === null || unavailable !== null) {
      skip(unavailable ?? resolve(msg("not connected")));
      continue;
    }
    const selfUpdate = resolveServerSelfUpdateCapability(config);
    const managedDenial = managedMachineUpdateDenial(config, resolve);
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const desktopAppUpdate = supportsDesktopAppUpdate(config);
    if (selfUpdate === null) {
      skip(resolve(msg("needs a manual update")));
      continue;
    }
    if (selfUpdate === "desktop-managed" && !desktopAppUpdate) {
      skip(resolve(UPDATE_ON_THAT_MACHINE));
      continue;
    }
    const target: ServerUpdateTarget = {
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      installation: config.environment.capabilities.serverInstallation,
      desktopAppUpdate,
      targetVersion,
    };
    targets.push(target);
  }
  return { targets, skipped };
}

function unavailableReason(
  machine: UpdateEverythingMachine,
  resolve: MessageResolver,
): string | null {
  if (machine.turnedOff === true) {
    return resolve(
      msg("turned off", {
        $context: "why a server update was skipped: its saved connection is off",
      }),
    );
  }
  if (!machine.connected) return machine.connectionError ?? resolve(msg("not connected"));
  if (machine.serverConfig === null)
    return resolve(
      msg("still loading", {
        $context: "why a server update was skipped: its settings have not arrived yet",
      }),
    );
  if (!machine.canMaintain) return resolve(msg("no permission"));
  if (machine.updateState.status === "running") return resolve(msg("already updating"));
  return null;
}

/**
 * The server refuses these with the same message; say so before the run instead of after.
 */
function managedMachineUpdateDenial(
  config: NonNullable<UpdateEverythingMachine["serverConfig"]>,
  resolve: MessageResolver,
): string | undefined {
  return managedUpdatesDenial(config.managedPolicy, resolve);
}

export interface UpdateEverythingSteps<
  Providers,
  Server extends { readonly environmentId: EnvironmentId },
  ServerResult,
> {
  readonly downloadLocal?: () => Promise<boolean>;
  readonly providerMachineIds: ReadonlyArray<EnvironmentId>;
  readonly updateProviders: (
    onMachineFinished: (environmentId: EnvironmentId) => void,
  ) => Promise<Providers>;
  readonly stageServers?: () => ReadonlyMap<EnvironmentId, Promise<unknown>>;
  readonly servers: ReadonlyArray<Server>;
  readonly updateServer: (server: Server) => Promise<ServerResult>;
  readonly waitForServerHandoff?: (
    server: Server,
    finished: Promise<ServerResult>,
  ) => Promise<void>;
}

/** Each server starts as soon as its own machine's providers (and any staged download) finish.
 * Install this app last when localReady; failed downloads skip only that install. */
export async function runUpdateEverything<
  Providers,
  Server extends { readonly environmentId: EnvironmentId },
  ServerResult,
>(
  steps: UpdateEverythingSteps<Providers, Server, ServerResult>,
): Promise<{
  readonly localReady: boolean;
  readonly providers: Providers;
  readonly servers: ReadonlyArray<Promise<ServerResult>>;
}> {
  const staged = new Map(
    Array.from(steps.stageServers?.() ?? [], ([id, stage]) => [id, stage.catch(() => undefined)]),
  );
  const providerGates = new Map(
    steps.providerMachineIds.map((id) => [id, Promise.withResolvers<boolean>()] as const),
  );
  const serverRuns = steps.servers.map((server) => {
    const gate = providerGates.get(server.environmentId);
    const started = (async (): Promise<{ readonly finished: Promise<ServerResult> } | null> => {
      if (gate !== undefined && !(await gate.promise)) return null;
      await staged.get(server.environmentId);
      return { finished: Promise.resolve().then(() => steps.updateServer(server)) };
    })();
    const handoff = started.then(async (run) => {
      if (run === null) return;
      if (steps.waitForServerHandoff) {
        await steps.waitForServerHandoff(server, run.finished);
      } else {
        await run.finished;
      }
    });
    return { started, handoff };
  });
  const providersPromise = Promise.resolve()
    .then(() =>
      steps.updateProviders((environmentId) => {
        providerGates.get(environmentId)?.resolve(true);
      }),
    )
    .then(
      (providers) => {
        for (const gate of providerGates.values()) gate.resolve(true);
        return providers;
      },
      (error: unknown) => {
        for (const gate of providerGates.values()) gate.resolve(false);
        throw error;
      },
    );
  const localPromise = Promise.resolve().then(() => steps.downloadLocal?.() ?? true);
  const [localOutcome, providersOutcome, handoffsOutcome] = await Promise.allSettled([
    localPromise,
    providersPromise,
    Promise.all(serverRuns.map(({ handoff }) => handoff)),
  ]);
  if (
    localOutcome.status === "rejected" ||
    providersOutcome.status === "rejected" ||
    handoffsOutcome.status === "rejected"
  ) {
    await Promise.allSettled(serverRuns.map(({ started }) => started.then((run) => run?.finished)));
    if (localOutcome.status === "rejected") throw localOutcome.reason;
    if (providersOutcome.status === "rejected") throw providersOutcome.reason;
    if (handoffsOutcome.status === "rejected") throw handoffsOutcome.reason;
  }
  const startedServers = await Promise.all(serverRuns.map(({ started }) => started));
  return {
    localReady: localOutcome.value,
    providers: providersOutcome.value,
    servers: startedServers.flatMap((run) => (run === null ? [] : [run.finished])),
  };
}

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
  readonly localVersion: string | null;
  readonly phase: "updating" | "countdown" | "installing";
  readonly restartAt: number | null;
  readonly machines: ReadonlyArray<UpdateRunMachine>;
}

export function machineProviderFailure(
  outcomes: readonly ProviderUpdateRunOutcome[],
  resolve: MessageResolver = m,
): string | null {
  const failed = outcomes.find((outcome) => outcome.status === "failed");
  if (failed) return failed.line;
  return outcomes.some((outcome) => outcome.status === "interrupted")
    ? resolve(msg("Provider update interrupted"))
    : null;
}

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

/** "current": the server already runs the target, so retrying it only settles the row. */
export type RestoredRetry = ServerUpdateTarget | "current";

/** A row restored after this app relaunched keeps only its target version, so its retry is
 * rebuilt from the server as it is now, as the dialog would. Null when there is nothing to retry. */
export function resolveRestoredRetry(
  machine: UpdateRunMachine,
  machines: ReadonlyArray<UpdateEverythingMachine>,
): RestoredRetry | null {
  const targetVersion = machine.handedOffVersion;
  if (machine.result !== "failed" || machine.server !== null || targetVersion === null) return null;
  const current = machines.find(({ environmentId }) => environmentId === machine.environmentId);
  if (current === undefined) return null;
  const config = current.serverConfig;
  if (
    current.connected &&
    config !== null &&
    resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
  ) {
    return "current";
  }
  return collectServerUpdateTargets([current], targetVersion).targets[0] ?? null;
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

const UPDATE_SLOW_AFTER_MS = 3 * 60 * 1000;

export function formatUpdateElapsed(ms: number, resolve: MessageResolver = m): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return resolve(msg("<1m"));
  if (minutes < 60) return resolve(msg("{minutes}m", { minutes }));
  return resolve(
    msg("{hours}h {minutes}m", { hours: Math.floor(minutes / 60), minutes: minutes % 60 }),
  );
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

const isActive = (status: UpdateRunMachineStatus) => status !== "done" && status !== "failed";

export function describeUpdateCapsule(
  run: UpdateEverythingRun,
  machines: ReadonlyArray<UpdateRunMachineView>,
  local: UpdateRunLocalState,
  now: number,
  resolve: MessageResolver = m,
): UpdateCapsuleView {
  if (run.phase === "countdown" && run.restartAt !== null) {
    const seconds = Math.max(0, Math.ceil((run.restartAt - now) / 1000));
    return {
      tone: "default",
      label: resolve(msg("Restart in {seconds}s", { seconds })),
      action: "later",
    };
  }
  if (run.phase === "installing") {
    return { tone: "default", label: resolve(msg("Restarting…")), action: null };
  }
  const active = machines.filter(({ status }) => isActive(status) && status !== "waiting");
  const slowest = active.toSorted((a, b) => a.machine.startedAt - b.machine.startedAt)[0];
  if (slowest && now - slowest.machine.startedAt >= UPDATE_SLOW_AFTER_MS) {
    return {
      tone: "slow",
      label: slowest.machine.label,
      slow: {
        status: resolve(RUN_STATUS_LABELS[slowest.status]),
        elapsed: formatUpdateElapsed(now - slowest.machine.startedAt, resolve),
      },
      action: null,
    };
  }
  const done = machines.filter(({ status }) => status === "done").length;
  if (machines.some(({ status }) => isActive(status))) {
    return {
      tone: "default",
      label: resolve(msg("{done} of {total} updated", { done, total: machines.length })),
      action: null,
    };
  }
  if (local?.status === "downloading") {
    return {
      tone: "default",
      label:
        local.percent === null
          ? resolve(msg("Downloading"))
          : resolve(msg("Downloading {percent}%", { percent: Math.floor(local.percent) })),
      action: null,
    };
  }
  const failed = machines.filter(({ status }) => status === "failed");
  if (failed.length > 0) {
    return {
      tone: "failed",
      label:
        failed.length === 1
          ? resolve(msg("{machine} failed", { machine: failed[0]!.machine.label }))
          : resolve(
              msg("{count, plural, one {{count} failed} other {{count} failed}}", {
                count: failed.length,
              }),
            ),
      action: failed.some(
        ({ machine, restoredRetry }) => machine.server !== null || restoredRetry !== null,
      )
        ? "retry"
        : "dismiss",
    };
  }
  return {
    tone: "default",
    label: resolve(msg("{done} of {total} updated", { done, total: machines.length })),
    action: null,
  };
}

/** `msg()` strings: resolve them with `m` or `useMessages()` where they show. */
export const RUN_STATUS_LABELS: Record<UpdateRunMachineStatus, string> = {
  providers: msg("updating providers"),
  waiting: msg("waiting"),
  downloading: msg("downloading"),
  restarting: msg("restarting"),
  done: msg("done"),
  failed: msg("failed"),
};

export interface UpdateEverythingResult {
  readonly localVersion: string | null;
  readonly updatedServers: number;
  readonly updatedProviders: number;
  readonly failures: ReadonlyArray<string>;
  readonly restarting: ReadonlyArray<string>;
}

export function collectUpdateEverythingResult(input: {
  readonly localVersion: string | null;
  readonly localFailures: ReadonlyArray<string>;
  readonly servers: ReadonlyArray<{
    readonly label: string;
    readonly outcome: ServerUpdateOutcome;
  }>;
  readonly providers: ReadonlyArray<ProviderUpdateRunOutcome>;
}): UpdateEverythingResult {
  return {
    localVersion: input.localVersion,
    updatedServers: input.servers.filter(({ outcome }) => outcome.status === "updated").length,
    updatedProviders: countUpdatedProviders(input.providers),
    restarting: [],
    failures: [
      ...input.localFailures.map((failure) => m(msg("This app: {failure}", { failure }))),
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
  const machines = formatConjunctionList(result.restarting, getActiveLocale(), m);
  const restarting =
    result.restarting.length === 0
      ? []
      : [
          m(
            msg(
              "{count, plural, one {{machines} is still restarting.} other {{machines} are still restarting.}}",
              { count: result.restarting.length, machines },
            ),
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

export interface UpdateEverythingPlan {
  readonly localVersion: string | null;
  /** Machines whose servers this app hosts; this app's update restarts them. */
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
    readonly candidates: ReadonlyArray<{ readonly driver: ProviderDriverKind }>;
  }>;
  readonly skipped: ReadonlyArray<SkippedMachine>;
}

export interface UpdateEverythingRow {
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly app: "this-app" | "server" | "desktop-app" | null;
  readonly skipped: string | null;
  readonly providers: ReadonlyArray<string>;
}

/** "Update this app, 2 servers, and 3 providers" as one sentence per combination; null when nothing. */
function updateTargetsSentence(
  verb: "update" | "updated",
  targets: {
    readonly app: boolean;
    readonly servers: number;
    readonly providers: number;
    readonly providerMachines?: number;
  },
  resolve: MessageResolver,
): string | null {
  const { app, servers, providers } = targets;
  const values = { servers, providers };
  const update = verb === "update";
  if (app && servers > 0 && providers > 0) {
    return update
      ? resolve(
          msg(
            "Update this app, {servers, plural, one {{servers} server} other {{servers} servers}}, and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated this app, {servers, plural, one {{servers} server} other {{servers} servers}}, and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        );
  }
  if (app && servers > 0) {
    return update
      ? resolve(
          msg(
            "Update this app and {servers, plural, one {{servers} server} other {{servers} servers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated this app and {servers, plural, one {{servers} server} other {{servers} servers}}",
            values,
          ),
        );
  }
  if (app && providers > 0) {
    return update
      ? resolve(
          msg(
            "Update this app and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated this app and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        );
  }
  if (servers > 0 && providers > 0) {
    return update
      ? resolve(
          msg(
            "Update {servers, plural, one {{servers} server} other {{servers} servers}} and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated {servers, plural, one {{servers} server} other {{servers} servers}} and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        );
  }
  if (app) return update ? resolve(msg("Update this app")) : resolve(msg("Updated this app"));
  if (servers > 0) {
    return update
      ? resolve(
          msg("Update {servers, plural, one {{servers} server} other {{servers} servers}}", values),
        )
      : resolve(
          msg(
            "Updated {servers, plural, one {{servers} server} other {{servers} servers}}",
            values,
          ),
        );
  }
  if (providers > 0) {
    const machines = targets.providerMachines ?? 0;
    if (update && machines > 1) {
      return resolve(
        msg(
          "Update {providers, plural, one {{providers} provider} other {{providers} providers}} on {machines, plural, one {{machines} machine} other {{machines} machines}}",
          { providers, machines },
        ),
      );
    }
    return update
      ? resolve(
          msg(
            "Update {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        );
  }
  return null;
}

/** One row per machine: this app's machines first, then servers, provider-only, and skipped. */
export function describeUpdateEverything(
  plan: UpdateEverythingPlan,
  resolve: MessageResolver = m,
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
    if (plan.localMachines.length === 0) {
      update(null, resolve(msg("This app")), { app: "this-app" });
    }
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
      resolve,
    ) ?? resolve(msg("Update {items}", { items: "" }));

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
