import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { uncheckedProviderNames } from "@t3tools/client-runtime/provider-update-all";
import {
  describeOutdatedHost,
  EnvironmentRegistry,
  updateOutdatedHost,
} from "@t3tools/client-runtime/connection";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import {
  nudgeReconnectDuringUpdateRestart,
  runServerUpdate,
  serverUpdateFailure,
  serverUpdateStateForServerVersion,
  type ServerUpdateStage,
  type ServerUpdateState,
} from "@t3tools/client-runtime/state/server";
import { AuthEnvironmentMaintainScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { type ServerSelfUpdateOutcome, type ServerConfig } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { DesktopBridgeRef } from "../../lib/desktop.ts";
import * as Environments from "../Environments.ts";
import {
  oneClickProviderUpdates,
  type ProviderUpdateCandidate,
  type ProviderUpdateOutcome,
  type ServerUpdateOutcome,
  type ServerUpdateTarget,
  type UpdateEverythingMachine,
} from "../../domain/updates/updateEverything.logic.ts";

/** One environment as an update run sees it. `connectionError` is a marked msg, or plain text. */
export interface FleetMachine extends UpdateEverythingMachine {
  /** One-click provider updates, empty unless connected and allowed to manage providers. */
  readonly providerUpdates: ReadonlyArray<ProviderUpdateCandidate>;
  /** Providers it could update whose latest version it could not look up, as one list; "" if none. */
  readonly uncheckedProviders: string;
}

const IDLE: ServerUpdateState = { status: "idle" };

/** What reaching an outdated host needs besides an HttpClient: the registry, resolver and socket. */
type OutdatedHostServices = Exclude<
  | Effect.Services<ReturnType<typeof updateOutdatedHost>>
  | Effect.Services<ReturnType<typeof describeOutdatedHost>>,
  HttpClient.HttpClient
>;
const CONFIG_WAIT = Duration.seconds(5);

/**
 * The connected machines an "update everything" run or a track switch moves, and the
 * operations it runs on each. Server updates go through client-runtime's `runServerUpdate`,
 * the same core apps/web's `updateServer` atom command wraps.
 */
export class UpdateFleet extends Context.Service<
  UpdateFleet,
  {
    /** Every registered environment, primary first, with its config and update state. */
    readonly machines: Stream.Stream<ReadonlyArray<FleetMachine>>;
    /** Updates one server and waits until it is back on the target; never fails. */
    readonly updateServer: (target: ServerUpdateTarget, m: M) => Effect.Effect<ServerUpdateOutcome>;
    /** Asks a server to download its update ahead of the restart; failures are ignored. */
    readonly stageServer: (target: ServerUpdateTarget) => Effect.Effect<void>;
    readonly updateProvider: (
      machine: { readonly environmentId: EnvironmentId; readonly label: string },
      candidate: ProviderUpdateCandidate,
      m: M,
    ) => Effect.Effect<ProviderUpdateOutcome>;
    /**
     * Drops each manageable machine's cached latest provider versions, so new updates show. With
     * `report` it also returns apps/web's lines for the machines that could not check.
     * `versionsFailed`: a machine could not look up provider versions at all. The server checks
     * versions before it refreshes models, so a failed model refresh still knows them.
     */
    readonly refreshProviders: (report: M | null) => Effect.Effect<{
      readonly lines: ReadonlyArray<string>;
      readonly versionsFailed: boolean;
    }>;
    /** Threads now running on these machines, which a restart interrupts. */
    readonly runningThreads: (ids: ReadonlyArray<EnvironmentId>) => Effect.Effect<number>;
    /** One machine's update state as this client runs it, with its config; null while unknown. */
    readonly serverUpdate: (environmentId: EnvironmentId) => Stream.Stream<{
      readonly state: ServerUpdateState;
      readonly config: FleetMachine["serverConfig"];
    }>;
    /** One machine's server version as it changes; null while unknown. */
    readonly serverVersion: (environmentId: EnvironmentId) => Stream.Stream<string | null>;
    /** The update outcomes the machine's server reports as it comes back; for followers. */
    readonly updateOutcomes: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<ServerSelfUpdateOutcome>;
    /** Retries a restarting machine's connection until the update ends; for followers. */
    readonly nudgeReconnect: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /**
     * apps/web's updateOutdatedServer: updates a host that refuses this client's protocol over a
     * bare socket, reporting its progress in the same update state; never fails.
     */
    readonly updateOutdatedServer: (
      target: {
        readonly environmentId: EnvironmentId;
        readonly targetVersion: string;
        /** From the host's descriptor; an outdated host never delivers a server config. */
        readonly fromVersion: string | null;
      },
      m: M,
    ) => Effect.Effect<ServerUpdateOutcome>;
    /** The server version an outdated host's descriptor reports, or null when it cannot be read. */
    readonly outdatedServerVersion: (environmentId: EnvironmentId) => Effect.Effect<string | null>;
    /** Restores an update state, as for a server still restarting after this app relaunched. */
    readonly setUpdateState: (
      environmentId: EnvironmentId,
      state: ServerUpdateState,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/web-effect/services/desktop/UpdateFleet") {}

const isProviderSetupError = Schema.is(ProviderSetupError);

const isRunning = (status: string) =>
  status === "preparing" || status === "starting" || status === "running";

const sameMachines = (a: ReadonlyArray<FleetMachine>, b: ReadonlyArray<FleetMachine>) =>
  a.length === b.length && a.every((machine, index) => machineEquals(machine, b[index]!));

function machineEquals(a: FleetMachine, b: FleetMachine) {
  return (
    a.environmentId === b.environmentId &&
    a.label === b.label &&
    a.serverConfig === b.serverConfig &&
    a.connected === b.connected &&
    a.connectionError === b.connectionError &&
    a.turnedOff === b.turnedOff &&
    a.hostedByThisApp === b.hostedByThisApp &&
    a.canMaintain === b.canMaintain &&
    a.updateState === b.updateState &&
    JSON.stringify(a.providerUpdates) === JSON.stringify(b.providerUpdates) &&
    a.uncheckedProviders === b.uncheckedProviders
  );
}

const make = Effect.gen(function* () {
  const environments = yield* Environments.Environments;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const updateStates = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ServerUpdateState>>(
    new Map(),
  );
  const pending = new Set<EnvironmentId>();
  const isElectron = (yield* DesktopBridgeRef) !== undefined;
  // What reaching an outdated host takes; HttpClient is the page's fetch.
  const outdatedContext = yield* Effect.context<OutdatedHostServices>();

  const setState = (environmentId: EnvironmentId, state: ServerUpdateState) =>
    SubscriptionRef.update(updateStates, (map) => new Map(map).set(environmentId, state));

  // Servers this desktop app runs (its primary and local backends) update with the app.
  const hostedIds = SubscriptionRef.changes(registry.entries).pipe(
    Stream.map(
      (entries) =>
        new Set(
          isElectron
            ? [...entries]
                .filter(
                  ([, entry]) =>
                    entry.target._tag === "PrimaryConnectionTarget" ||
                    (entry.target._tag === "BearerConnectionTarget" &&
                      entry.target.connectionId.startsWith("local:")),
                )
                .map(([id]) => id)
            : [],
        ),
    ),
  );

  const grantsOf = (environmentId: EnvironmentId, connected: boolean) =>
    connected
      ? environments.sessionGrants(environmentId).pipe(
          Effect.map((grants) => ({
            maintain: grants.authenticated && grants.scopes.includes(AuthEnvironmentMaintainScope),
            providers: grants.authenticated && grants.scopes.includes(AuthProvidersManageScope),
          })),
          Effect.orElseSucceed(() => ({ maintain: false, providers: false })),
        )
      : Effect.succeed({ maintain: false, providers: false });

  const machineOf = (entry: Environments.EnvironmentEntry): Stream.Stream<FleetMachine> => {
    const id = entry.environmentId;
    const connected = entry.phase === "connected";
    return Stream.zipLatestAll(
      Stream.fromEffect(grantsOf(id, connected)),
      servers.config(id),
      SubscriptionRef.changes(updateStates).pipe(
        Stream.map((map) => map.get(id) ?? IDLE),
        Stream.changes,
      ),
    ).pipe(
      Stream.map(([grants, config, updateState]): FleetMachine => ({
        environmentId: id,
        label: entry.label,
        serverConfig: config,
        connected,
        connectionError: entry.error,
        turnedOff: entry.enabled === false,
        hostedByThisApp: false,
        canMaintain: grants.maintain,
        updateState: serverUpdateStateForServerVersion(
          updateState,
          config?.environment.serverVersion ?? null,
        ),
        providerUpdates:
          connected && grants.providers && config !== null
            ? oneClickProviderUpdates(config.providers)
            : [],
        uncheckedProviders:
          connected && grants.providers && config !== null
            ? uncheckedProviderNames(config.providers)
            : "",
      })),
    );
  };

  const machines: Stream.Stream<ReadonlyArray<FleetMachine>> = environments.entries.pipe(
    Stream.changesWith(
      (a, b) =>
        a.length === b.length &&
        a.every(
          (entry, index) =>
            entry.environmentId === b[index]!.environmentId &&
            entry.label === b[index]!.label &&
            entry.phase === b[index]!.phase &&
            entry.enabled === b[index]!.enabled &&
            entry.error === b[index]!.error,
        ),
    ),
    Stream.switchMap((entries) =>
      entries.length === 0
        ? Stream.succeed<ReadonlyArray<FleetMachine>>([])
        : Stream.zipLatestAll(hostedIds, ...entries.map(machineOf)).pipe(
            Stream.map(([hosted, ...list]) =>
              list.map((machine) =>
                hosted.has(machine.environmentId) ? { ...machine, hostedByThisApp: true } : machine,
              ),
            ),
          ),
    ),
    Stream.changesWith(sameMachines),
  );

  const currentConfig = (environmentId: EnvironmentId) =>
    servers.config(environmentId).pipe(
      Stream.runHead,
      Effect.timeoutOption(CONFIG_WAIT),
      Effect.map((head) => Option.getOrNull(Option.flatten(head))),
    );

  const updateServer = Effect.fn("UpdateFleet.updateServer")(
    function* (target: ServerUpdateTarget, m: M) {
      const id = target.environmentId;
      if (pending.has(id)) return { status: "skipped" } as const;
      pending.add(id);
      let config: ServerConfig | null = yield* currentConfig(id);
      // The core reads the config again when the server accepts, so keep it current meanwhile.
      yield* servers.config(id).pipe(
        Stream.runForEach((next) => Effect.sync(() => void (config = next))),
        Effect.forkScoped,
      );
      const exit = yield* runServerUpdate({
        target: {
          environmentId: id,
          input: {
            targetVersion: target.targetVersion,
            ...(target.channel === undefined ? {} : { channel: target.channel }),
            ...(target.targetDatabaseMigration === undefined
              ? {}
              : { targetDatabaseMigration: target.targetDatabaseMigration }),
          },
        },
        currentConfig: () => config,
        setState: (state) => setState(id, state),
        // Settings writes here go straight to the server, with no queue to wait behind.
        awaitQueuedConfigWrites: Effect.void,
      }).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.exit,
      );
      if (Exit.isSuccess(exit)) return { status: "updated" } as const;
      if (Cause.hasInterruptsOnly(exit.cause)) return { status: "skipped" } as const;
      const error = Cause.squash(exit.cause);
      return {
        status: "failed",
        message: thrownErrorMessage(error, m) ?? m(msg("Server update failed.")),
      } as const;
    },
    (effect, target) =>
      effect.pipe(
        Effect.scoped,
        Effect.ensuring(Effect.sync(() => pending.delete(target.environmentId))),
      ),
  );

  return UpdateFleet.of({
    machines,
    updateServer,
    stageServer: Effect.fn("UpdateFleet.stageServer")(function* (target) {
      yield* environments.rpc(target.environmentId).client.pipe(
        Effect.flatMap((client) =>
          client[WS_METHODS.serverUpdateServer]({
            targetVersion: target.targetVersion,
            stageOnly: true,
          }),
        ),
        Effect.ignore,
      );
    }),
    updateProvider: Effect.fn("UpdateFleet.updateProvider")(function* (machine, candidate, m) {
      const label = `${machine.label} · ${PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver}`;
      const exit = yield* environments.rpc(machine.environmentId).client.pipe(
        Effect.flatMap((client) =>
          client[WS_METHODS.serverUpdateProvider]({
            provider: candidate.driver,
            instanceId: candidate.instanceId,
          }),
        ),
        Effect.exit,
      );
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) return { status: "interrupted" } as const;
        const error = Cause.squash(exit.cause);
        return {
          status: "failed",
          line: `${label}: ${thrownErrorMessage(error, m) ?? m(msg("Provider update failed."))}`,
        } as const;
      }
      const provider = exit.value.providers.find(
        (entry) => entry.instanceId === candidate.instanceId,
      );
      return provider?.updateState?.status === "succeeded"
        ? ({ status: "updated", driver: candidate.driver } as const)
        : ({
            status: "failed",
            line: `${label}: ${provider?.updateState?.message ?? m(msg("Provider update did not finish."))}`,
          } as const);
    }),
    refreshProviders: Effect.fn("UpdateFleet.refreshProviders")(function* (report) {
      const list = yield* machines.pipe(
        Stream.runHead,
        Effect.map(Option.getOrElse((): ReadonlyArray<FleetMachine> => [])),
      );
      const results = yield* Effect.forEach(
        list.filter((machine) => machine.connected),
        (machine) =>
          grantsOf(machine.environmentId, true).pipe(
            Effect.flatMap((grants) =>
              grants.providers
                ? environments.rpc(machine.environmentId).client.pipe(
                    Effect.flatMap((client) =>
                      client[WS_METHODS.serverRefreshProviders]({
                        refreshModels: true,
                        // The pushed state lags this reply, so a check that reports reads the reply.
                        omitProviders: report === null,
                      }),
                    ),
                    Effect.exit,
                    Effect.map((exit) => ({ machine, exit })),
                  )
                : Effect.succeed(null),
            ),
          ),
        { concurrency: "unbounded" },
      );
      const failures = results.flatMap((result) =>
        result === null || Exit.isSuccess(result.exit) || Cause.hasInterruptsOnly(result.exit.cause)
          ? []
          : [{ machine: result.machine, error: Cause.squash(result.exit.cause) }],
      );
      const versionsFailed = failures.some(
        ({ error }) => !isProviderSetupError(error) || error.operation !== "refresh-models",
      );
      if (report === null) return { lines: [], versionsFailed };
      const failed = failures.map(({ machine, error }) => {
        return `${machine.label}: ${thrownErrorMessage(error, report) ?? report(msg("Refresh failed."))}`;
      });
      const unchecked = results.flatMap((result) => {
        if (result === null || Exit.isFailure(result.exit)) return [];
        const names = uncheckedProviderNames(result.exit.value.providers);
        return names === "" ? [] : [`${result.machine.label}: ${names}`];
      });
      return { lines: [...failed, ...unchecked], versionsFailed };
    }),
    serverUpdate: (environmentId) =>
      Stream.zipLatest(
        SubscriptionRef.changes(updateStates).pipe(
          Stream.map((map) => map.get(environmentId) ?? IDLE),
          Stream.changes,
        ),
        servers.config(environmentId),
      ).pipe(Stream.map(([state, config]) => ({ state, config }))),
    runningThreads: Effect.fn("UpdateFleet.runningThreads")(function* (ids) {
      const counts = yield* Effect.forEach(
        ids,
        (id) =>
          shells.changes(id).pipe(
            Stream.runHead,
            Effect.timeoutOption(CONFIG_WAIT),
            Effect.map((head) =>
              Option.match(Option.flatten(head), {
                onNone: () => 0,
                onSome: (state) =>
                  Option.match(state.snapshot, {
                    onNone: () => 0,
                    onSome: (snapshot) =>
                      snapshot.threads.filter((thread) => isRunning(thread.status)).length,
                  }),
              }),
            ),
          ),
        { concurrency: "unbounded" },
      );
      return counts.reduce((sum, count) => sum + count, 0);
    }),
    serverVersion: (environmentId) =>
      servers.config(environmentId).pipe(
        Stream.map((config) => config?.environment.serverVersion ?? null),
        Stream.changes,
      ),
    // apps/web's serverEnvironment.updateOutcome: the outcome a ready server reports.
    updateOutcomes: (environmentId) =>
      environments
        .rpc(environmentId)
        .follow((client) => client[WS_METHODS.subscribeServerLifecycle]({}))
        .pipe(
          Stream.filterMap((event) =>
            event.type === "ready" && event.payload.updateOutcome !== undefined
              ? Result.succeed(event.payload.updateOutcome)
              : Result.failVoid,
          ),
          Stream.catchCause(() => Stream.empty),
        ),
    nudgeReconnect: Effect.fn("UpdateFleet.nudgeReconnect")(function* (environmentId) {
      yield* nudgeReconnectDuringUpdateRestart({
        stateChanges: environments.connectionState(environmentId),
        retryNow: environments.retry(environmentId),
      });
    }),
    updateOutdatedServer: Effect.fn("UpdateFleet.updateOutdatedServer")(
      function* ({ environmentId, targetVersion, fromVersion }, m) {
        if (pending.has(environmentId)) return { status: "skipped" } as const;
        pending.add(environmentId);
        const from = fromVersion ?? targetVersion;
        let stage: ServerUpdateStage = "downloading";
        const setStage = (next: ServerUpdateStage) =>
          Effect.suspend(() => {
            stage = next;
            return setState(environmentId, {
              status: "running",
              stage: next,
              fromVersion: from,
              targetVersion,
            });
          });
        yield* setStage(stage);
        const exit = yield* updateOutdatedHost(environmentId, { targetVersion }, setStage).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideContext(outdatedContext),
          Effect.exit,
        );
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
          yield* setState(environmentId, IDLE);
          return Exit.isSuccess(exit)
            ? ({ status: "updated" } as const)
            : ({ status: "skipped" } as const);
        }
        const error = Cause.squash(exit.cause);
        yield* setState(environmentId, {
          status: "failed",
          stage,
          fromVersion: from,
          targetVersion,
          ...serverUpdateFailure(error),
        });
        return {
          status: "failed",
          message: thrownErrorMessage(error, m) ?? m(msg("Server update failed.")),
        } as const;
      },
      (effect, { environmentId }) =>
        effect.pipe(Effect.ensuring(Effect.sync(() => pending.delete(environmentId)))),
    ),
    outdatedServerVersion: Effect.fn("UpdateFleet.outdatedServerVersion")((environmentId) =>
      describeOutdatedHost(environmentId).pipe(
        Effect.timeout("20 seconds"),
        Effect.map((descriptor) => descriptor.serverVersion),
        Effect.provideContext(outdatedContext),
        Effect.orElseSucceed(() => null),
      ),
    ),
    setUpdateState: Effect.fn("UpdateFleet.setUpdateState")(function* (environmentId, state) {
      yield* setState(environmentId, state);
    }),
  });
});

export const layer = Layer.effect(UpdateFleet, make);

/** For tests: fixed machines and recorded operations. */
export const layerFor = (input: {
  readonly machines: ReadonlyArray<FleetMachine>;
  readonly updateServer?: (target: ServerUpdateTarget) => Effect.Effect<ServerUpdateOutcome>;
  readonly updateProvider?: (
    machine: { readonly environmentId: EnvironmentId },
    candidate: ProviderUpdateCandidate,
  ) => Effect.Effect<ProviderUpdateOutcome>;
  readonly updateOutcomes?: Stream.Stream<ServerSelfUpdateOutcome>;
  readonly setUpdateState?: (environmentId: EnvironmentId, state: ServerUpdateState) => void;
}) =>
  Layer.effect(
    UpdateFleet,
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.make(input.machines);
      return UpdateFleet.of({
        machines: SubscriptionRef.changes(state),
        updateServer: Effect.fn("UpdateFleet.updateServer")((target: ServerUpdateTarget) =>
          (input.updateServer?.(target) ?? Effect.succeed({ status: "updated" } as const)).pipe(
            Effect.tap((outcome) =>
              outcome.status === "updated"
                ? SubscriptionRef.update(state, (list) =>
                    list.map((machine) =>
                      machine.environmentId === target.environmentId &&
                      machine.serverConfig !== null
                        ? {
                            ...machine,
                            serverConfig: {
                              ...machine.serverConfig,
                              environment: {
                                ...machine.serverConfig.environment,
                                serverVersion: target.targetVersion,
                              },
                            },
                          }
                        : machine,
                    ),
                  )
                : Effect.void,
            ),
          ),
        ),
        stageServer: Effect.fn("UpdateFleet.stageServer")(function* () {}),
        updateProvider: Effect.fn("UpdateFleet.updateProvider")(
          (machine, candidate) =>
            input.updateProvider?.(machine, candidate) ??
            Effect.succeed({ status: "updated", driver: candidate.driver } as const),
        ),
        refreshProviders: Effect.fn("UpdateFleet.refreshProviders")(() =>
          Effect.succeed({ lines: [], versionsFailed: false }),
        ),
        serverUpdate: (environmentId) =>
          SubscriptionRef.changes(state).pipe(
            Stream.map((list) => {
              const machine = list.find((entry) => entry.environmentId === environmentId);
              return { state: machine?.updateState ?? IDLE, config: machine?.serverConfig ?? null };
            }),
          ),
        runningThreads: Effect.fn("UpdateFleet.runningThreads")(() => Effect.succeed(0)),
        serverVersion: (environmentId) =>
          SubscriptionRef.changes(state).pipe(
            Stream.map(
              (list) =>
                list.find((machine) => machine.environmentId === environmentId)?.serverConfig
                  ?.environment.serverVersion ?? null,
            ),
          ),
        updateOutcomes: () => input.updateOutcomes ?? Stream.never,
        nudgeReconnect: Effect.fn("UpdateFleet.nudgeReconnect")(function* () {}),
        updateOutdatedServer: Effect.fn("UpdateFleet.updateOutdatedServer")(() =>
          Effect.succeed({ status: "updated" } as const),
        ),
        outdatedServerVersion: Effect.fn("UpdateFleet.outdatedServerVersion")(() =>
          Effect.succeed(null),
        ),
        setUpdateState: Effect.fn("UpdateFleet.setUpdateState")((environmentId, state) =>
          Effect.sync(() => input.setUpdateState?.(environmentId, state)),
        ),
      });
    }),
  );

/** Browsers and tests without connected machines. */
export const layerEmpty = layerFor({ machines: [] });
