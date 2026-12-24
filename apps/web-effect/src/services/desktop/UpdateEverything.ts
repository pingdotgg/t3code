import { type DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { acceptsTrackSwitchRelease } from "@t3tools/shared/cliRelease";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ServerUpdateTerminalError } from "@t3tools/client-runtime/state/server";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { storedJson } from "../../lib/storage.ts";
import * as DesktopHost from "../DesktopHost.ts";
import { type FleetMachine, UpdateFleet } from "./UpdateFleet.ts";
import {
  closeFinishedUpdateRun,
  collectUpdateEverythingResult,
  finishMachineProviders,
  getUpdateEverythingToastView,
  isServerUpdateHandedOff,
  machineProviderFailure,
  type ProviderUpdateCandidate,
  type ProviderUpdateOutcome,
  resolveRestoredRetry,
  type ServerUpdateOutcome,
  type ServerUpdateTarget,
  serverIsBehind,
  type UpdateEverythingResult,
  type UpdateEverythingRun,
  type UpdateRunMachine,
} from "../../domain/updates/updateEverything.logic.ts";

// Port of apps/web's useUpdateEverything run and updateEverythingRun.tsx: the run lives in this
// service, not in a component, so it survives the dialog and the sidebar re-rendering.

const UPDATE_RESTART_DELAY = Duration.seconds(5);
// Covers a background service's 30-minute trial start, like the server update itself.
const HANDOFF_TIMEOUT_MS = 32 * 60 * 1000;
const SAVED_RESULT_MAX_AGE_MS = 10 * 60 * 1000;

export interface UpdateNotice {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description?: string;
}

/** What one run does; `local` is null when this app stays as it is. */
export interface UpdateEverythingStart {
  readonly m: M;
  readonly appVersion: string;
  readonly servers: ReadonlyArray<ServerUpdateTarget>;
  readonly providerMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly candidates: ReadonlyArray<ProviderUpdateCandidate>;
  }>;
  /** Servers that can download their update while providers install. */
  readonly stageable: ReadonlyArray<EnvironmentId>;
  readonly trackSwitch: boolean;
  readonly local: {
    readonly version: string;
    readonly download: boolean;
    /** A track switch installs only a build at or past the checked release. */
    readonly switchRelease?: { readonly channel: DesktopUpdateChannel; readonly version: string };
  } | null;
}

const HandedOffServer = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  targetVersion: Schema.String,
  startedAt: Schema.Number,
  // apps/web's: the accepted update's id, so a rollback after the relaunch is reported.
  updateId: Schema.optionalKey(Schema.String),
});
type HandedOffServer = typeof HandedOffServer.Type;

export const savedResult = storedJson(
  "t3code:update-everything-result:v1",
  Schema.Struct({
    savedAt: Schema.Number,
    localVersion: Schema.NullOr(Schema.String),
    updatedServers: Schema.Number,
    updatedProviders: Schema.Number,
    failures: Schema.Array(Schema.String),
    handedOff: Schema.optional(Schema.Array(HandedOffServer)),
    trackSwitch: Schema.optionalKey(Schema.Boolean),
  }),
);

export class UpdateEverything extends Context.Service<
  UpdateEverything,
  {
    /** The run in progress, or null. */
    readonly run: Stream.Stream<UpdateEverythingRun | null>;
    /** Each finished run's summary, for a toast. */
    readonly notices: Stream.Stream<UpdateNotice>;
    /** Starts a run in the background; refused while one runs. */
    readonly start: (input: UpdateEverythingStart) => Effect.Effect<void>;
    /** "Later" during the restart countdown: this app stays, the servers carry on. */
    readonly postponeRestart: Effect.Effect<void>;
    readonly retryFailed: (m: M) => Effect.Effect<void>;
    readonly dismissSettled: Effect.Effect<void>;
    /** Installs a build already downloaded, saving the run so the relaunched app reports it. */
    readonly restartToInstall: (m: M) => Effect.Effect<void>;
    /** Once per launch: reports the run that restarted this app and follows its servers. */
    readonly restoreAfterLaunch: (m: M) => Effect.Effect<void>;
  }
>()("@t3tools/web-effect/services/desktop/UpdateEverything") {}

const make = Effect.gen(function* () {
  const fleet = yield* UpdateFleet;
  const host = yield* DesktopHost.DesktopHost;
  const scope = yield* Effect.scope;
  const runRef = yield* SubscriptionRef.make<UpdateEverythingRun | null>(null);
  const notices = yield* PubSub.unbounded<UpdateNotice>();
  let postpone: Deferred.Deferred<void> | null = null;
  let restored = false;

  const setRun = (update: (run: UpdateEverythingRun | null) => UpdateEverythingRun | null) =>
    SubscriptionRef.update(runRef, update);
  const updateMachines = (update: (machine: UpdateRunMachine) => UpdateRunMachine) =>
    setRun((run) => run && closeFinishedUpdateRun({ ...run, machines: run.machines.map(update) }));
  const settle = (
    environmentId: EnvironmentId,
    failure: string | null,
    options: { readonly serverUpdated?: boolean; readonly providerFailure?: string | null } = {},
  ) =>
    updateMachines((machine) =>
      machine.environmentId === environmentId
        ? {
            ...machine,
            result: failure === null ? "done" : "failed",
            failure,
            ...(options.serverUpdated ? { server: null } : {}),
            ...(options.providerFailure === undefined
              ? {}
              : { providerFailure: options.providerFailure }),
          }
        : machine,
    );
  const machinesNow = fleet.machines.pipe(
    Stream.runHead,
    Effect.map(Option.getOrElse((): ReadonlyArray<FleetMachine> => [])),
  );
  const notify = (result: UpdateEverythingResult, appVersion: string, m: M) => {
    const view = getUpdateEverythingToastView(result, appVersion, m);
    return view === null ? Effect.void : PubSub.publish(notices, view);
  };

  const saveResult = Effect.fn("UpdateEverything.saveResult")(function* (
    result: UpdateEverythingResult,
  ) {
    const run = yield* SubscriptionRef.get(runRef);
    const machines = yield* machinesNow;
    const handedOff = (run?.machines ?? []).flatMap((machine): HandedOffServer[] => {
      if (machine.result !== null) return [];
      const state = machines.find(
        (entry) => entry.environmentId === machine.environmentId,
      )?.updateState;
      const targetVersion =
        machine.handedOffVersion ??
        (state?.status === "running" ? state.targetVersion : machine.server?.targetVersion);
      const updateId = state?.status === "running" ? state.updateId : undefined;
      return targetVersion === undefined
        ? []
        : [
            {
              environmentId: machine.environmentId,
              label: machine.label,
              targetVersion,
              startedAt: machine.startedAt,
              ...(updateId === undefined ? {} : { updateId }),
            },
          ];
    });
    yield* savedResult.set({
      savedAt: yield* Clock.currentTimeMillis,
      localVersion: result.localVersion,
      updatedServers: result.updatedServers,
      updatedProviders: result.updatedProviders,
      failures: result.failures,
      handedOff,
      ...(run?.trackSwitch ? { trackSwitch: true } : {}),
    });
  });

  /** Installs this app's build; true when the app is restarting. */
  const installLocal = Effect.fn("UpdateEverything.installLocal")(function* (
    reportError: (title: string, description: string) => void,
    m: M,
    switchRelease?: { readonly channel: DesktopUpdateChannel; readonly version: string },
  ) {
    let expected: string | undefined;
    if (switchRelease !== undefined) {
      const current = yield* host.updateState.pipe(Stream.runHead);
      const downloaded = Option.match(current, {
        onNone: () => null,
        onSome: (state) => state.downloadedVersion,
      });
      if (
        downloaded === null ||
        !acceptsTrackSwitchRelease(downloaded, switchRelease.channel, switchRelease.version)
      ) {
        reportError(
          m(msg("Could not install update")),
          downloaded === null
            ? m(
                msg`This app downloaded nothing, not ${{ version: switchRelease.version }} or newer.`,
              )
            : m(
                msg`This app downloaded ${{ downloaded }}, not ${{ version: switchRelease.version }} or newer.`,
              ),
        );
        return false;
      }
      expected = downloaded;
    }
    const installed = yield* host.installUpdate(expected).pipe(Effect.result);
    if (installed._tag === "Failure") {
      reportError(m(msg("Could not install update")), installed.failure.message);
      return false;
    }
    const result = installed.success;
    if (!result.accepted) return false;
    const error = DesktopHost.updateActionError(result);
    if (error === null) return true;
    reportError(m(msg("Could not install update")), error);
    return false;
  });

  const waitForRestart = Effect.gen(function* () {
    const decided = yield* Deferred.make<void>();
    postpone = decided;
    const now = yield* Clock.currentTimeMillis;
    yield* setRun(
      (run) =>
        run && {
          ...run,
          phase: "countdown",
          restartAt: now + Duration.toMillis(UPDATE_RESTART_DELAY),
        },
    );
    const restart = yield* Deferred.await(decided).pipe(
      Effect.as(false),
      Effect.timeoutOrElse({
        duration: UPDATE_RESTART_DELAY,
        orElse: () => Effect.succeed(true),
      }),
    );
    postpone = null;
    return restart;
  });

  /** Waits until the server hands off (restarts) or its update ends, whichever is first. */
  const handedOff = (environmentId: EnvironmentId, finished: Fiber.Fiber<unknown>) =>
    Effect.raceFirst(
      Fiber.await(finished),
      fleet.machines.pipe(
        Stream.filter((list) =>
          list.some(
            (machine) =>
              machine.environmentId === environmentId &&
              isServerUpdateHandedOff(machine.updateState),
          ),
        ),
        Stream.runHead,
      ),
    ).pipe(Effect.asVoid);

  const execute = Effect.fn("UpdateEverything.execute")(function* (input: UpdateEverythingStart) {
    const { m } = input;
    const localFailures: Array<string> = [];
    const reportLocalError = (title: string, description: string) => {
      localFailures.push(`${title}: ${description}`);
    };
    const startedAt = yield* Clock.currentTimeMillis;
    const byId = new Map<EnvironmentId, UpdateRunMachine>();
    const blank = (environmentId: EnvironmentId, label: string): UpdateRunMachine => ({
      environmentId,
      label,
      updatesProviders: false,
      server: null,
      handedOffVersion: null,
      startedAt,
      result: null,
      failure: null,
      providerFailure: null,
    });
    for (const machine of input.providerMachines) {
      byId.set(machine.environmentId, {
        ...blank(machine.environmentId, machine.label),
        updatesProviders: true,
      });
    }
    // Track-only hosts save a setting and restart nothing, so they get a request but no row.
    for (const server of input.servers.filter((target) => target.trackOnly !== true)) {
      byId.set(server.environmentId, {
        ...blank(server.environmentId, server.serverLabel),
        updatesProviders: byId.get(server.environmentId)?.updatesProviders ?? false,
        server,
      });
    }
    const localVersion = input.local?.version ?? null;
    yield* setRun(() => ({
      ...(input.trackSwitch ? { trackSwitch: true } : {}),
      localVersion,
      phase: "updating",
      restartAt: null,
      machines: [...byId.values()],
    }));

    // A server downloads while its own machine's providers install, then updates once they finish.
    const providerMachineIds = new Set(
      input.providerMachines.map((machine) => machine.environmentId),
    );
    const staged = new Map<EnvironmentId, Fiber.Fiber<void>>();
    for (const server of input.servers) {
      if (
        providerMachineIds.has(server.environmentId) &&
        input.stageable.includes(server.environmentId)
      ) {
        staged.set(server.environmentId, yield* Effect.forkChild(fleet.stageServer(server)));
      }
    }
    const providersDone = new Map<EnvironmentId, Deferred.Deferred<void>>();
    for (const id of providerMachineIds) providersDone.set(id, yield* Deferred.make<void>());

    const downloadLocal =
      input.local?.download === true
        ? host.downloadUpdate.pipe(
            Effect.map((result) => {
              const error = DesktopHost.updateActionError(result);
              if (error !== null) reportLocalError(m(msg("Could not download update")), error);
              return result.completed;
            }),
            Effect.catch((error) =>
              Effect.sync(() => {
                reportLocalError(m(msg("Could not start update download")), error.message);
                return false;
              }),
            ),
          )
        : Effect.succeed(true);

    const providerFailures = new Map<EnvironmentId, string | null>();
    const finishedServers: Array<{ label: string; outcome: ServerUpdateOutcome }> = [];
    const providerUpdates = Effect.gen(function* () {
      // Each machine's row leaves the provider step when its own providers finish, as apps/web.
      const batches = yield* Effect.forEach(
        input.providerMachines,
        (machine) =>
          Effect.forEach(
            machine.candidates,
            (candidate) => fleet.updateProvider(machine, candidate, m),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.tap((outcomes) => {
              const failure = machineProviderFailure(outcomes, m);
              providerFailures.set(machine.environmentId, failure);
              return updateMachines((row) =>
                row.environmentId === machine.environmentId
                  ? finishMachineProviders(row, failure)
                  : row,
              );
            }),
            Effect.ensuring(
              Effect.suspend(() => {
                const done = providersDone.get(machine.environmentId);
                return done === undefined ? Effect.void : Deferred.succeed(done, undefined);
              }),
            ),
          ),
        { concurrency: "unbounded" },
      );
      const providers: ReadonlyArray<ProviderUpdateOutcome> = batches.flat();
      return providers;
    });
    const servers = Effect.gen(function* () {
      const fibers = yield* Effect.forEach(input.servers, (server) =>
        Effect.forkChild(
          Effect.gen(function* () {
            // apps/web: each server waits only on its own machine's providers and download.
            const done = providersDone.get(server.environmentId);
            if (done !== undefined) yield* Deferred.await(done);
            const stage = staged.get(server.environmentId);
            if (stage !== undefined) yield* Fiber.await(stage);
            const serverStartedAt = yield* Clock.currentTimeMillis;
            yield* updateMachines((row) =>
              row.environmentId === server.environmentId
                ? { ...row, startedAt: serverStartedAt }
                : row,
            );
            const outcome = yield* fleet.updateServer(server, m);
            if (server.trackOnly !== true) {
              const providerFailure = providerFailures.get(server.environmentId) ?? null;
              yield* settle(
                server.environmentId,
                outcome.status === "failed" ? outcome.message : providerFailure,
                { serverUpdated: outcome.status !== "failed", providerFailure },
              );
            }
            const finished = { label: server.serverLabel, outcome };
            finishedServers.push(finished);
            return finished;
          }),
        ),
      );
      yield* Effect.forEach(
        input.servers,
        (server, index) => handedOff(server.environmentId, fibers[index]!),
        { concurrency: "unbounded", discard: true },
      );
      return fibers;
    });

    const [localReady, providers, fibers] = yield* Effect.all(
      [downloadLocal, providerUpdates, servers],
      {
        concurrency: "unbounded",
      },
    );
    const result = (finished: ReadonlyArray<{ label: string; outcome: ServerUpdateOutcome }>) =>
      collectUpdateEverythingResult(
        {
          localVersion: null,
          localFailures,
          servers: finished,
          providers,
        },
        m,
      );
    if (localReady && input.local !== null && (yield* waitForRestart)) {
      yield* setRun((run) => run && { ...run, phase: "installing", restartAt: null });
      yield* saveResult({ ...result(finishedServers), localVersion });
      if (yield* installLocal(reportLocalError, m, input.local.switchRelease)) return;
      yield* savedResult.remove;
    }
    yield* setRun(
      (run) =>
        run &&
        closeFinishedUpdateRun({ ...run, phase: "updating", restartAt: null, localVersion: null }),
    );
    const all = yield* Fiber.joinAll(fibers);
    yield* notify(result(all), input.appVersion, m);
  });

  const followHandedOff = Effect.fn("UpdateEverything.followHandedOff")(function* (
    servers: ReadonlyArray<HandedOffServer>,
    trackSwitch: boolean,
    appVersion: string,
    m: M,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (servers.length === 0) return;
    yield* setRun(() => ({
      ...(trackSwitch ? { trackSwitch: true } : {}),
      localVersion: null,
      phase: "updating",
      restartAt: null,
      machines: servers.map((server) => ({
        environmentId: server.environmentId,
        label: server.label,
        updatesProviders: false,
        server: null,
        handedOffVersion: server.targetVersion,
        startedAt: server.startedAt,
        result: null,
        failure: null,
        providerFailure: null,
      })),
    }));
    const failures: string[] = [];
    let updatedServers = 0;
    yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen(function* () {
          // Update state is in memory, so restore it or this server's update is offered again.
          yield* fleet.setUpdateState(server.environmentId, {
            status: "running",
            stage: "resuming",
            fromVersion: server.targetVersion,
            targetVersion: server.targetVersion,
            ...(server.updateId === undefined ? {} : { updateId: server.updateId }),
          });
          const back = fleet.serverVersion(server.environmentId).pipe(
            Stream.filter(
              (version) => version !== null && !serverIsBehind(version, server.targetVersion),
            ),
            Stream.runHead,
            Effect.as<string | null>(null),
          );
          // A rollback restarts the old version, which the version check above never accepts.
          const rolledBack =
            server.updateId === undefined
              ? Effect.never
              : fleet.updateOutcomes(server.environmentId).pipe(
                  Stream.filter(
                    (outcome) => outcome.id === server.updateId && outcome.status !== "committed",
                  ),
                  Stream.runHead,
                  Effect.flatMap(
                    Option.match({
                      onNone: () => Effect.never,
                      onSome: (outcome) => {
                        const error = new ServerUpdateTerminalError({
                          targetVersion: server.targetVersion,
                          status: outcome.status,
                          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
                        });
                        return Effect.succeed(thrownErrorMessage(error, m) ?? error.message);
                      },
                    }),
                  ),
                );
          const result = yield* Effect.raceFirst(back, rolledBack).pipe(
            Effect.timeoutOption(
              Duration.millis(Math.max(0, server.startedAt + HANDOFF_TIMEOUT_MS - now)),
            ),
            Effect.raceFirst(
              fleet.nudgeReconnect(server.environmentId).pipe(Effect.andThen(Effect.never)),
            ),
          );
          yield* fleet.setUpdateState(server.environmentId, { status: "idle" });
          const failure = Option.match(result, {
            onNone: () =>
              m(msg`Not back after ${{ minutes: HANDOFF_TIMEOUT_MS / 60_000 }} minutes`),
            onSome: (reason) => reason,
          });
          yield* settle(server.environmentId, failure);
          if (failure === null) updatedServers += 1;
          else failures.push(m(msg`${{ machine: server.label }}: ${{ failure }}`));
        }),
      { concurrency: "unbounded", discard: true },
    );
    yield* notify(
      { localVersion: null, updatedServers, updatedProviders: 0, failures, restarting: [] },
      appVersion,
      m,
    );
  });

  const inScope = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.forkIn(scope), Effect.asVoid);

  return UpdateEverything.of({
    run: SubscriptionRef.changes(runRef),
    notices: Stream.fromPubSub(notices),
    start: Effect.fn("UpdateEverything.start")(function* (input) {
      if ((yield* SubscriptionRef.get(runRef)) !== null) return;
      yield* inScope(
        execute(input).pipe(
          Effect.catchCause((cause) =>
            setRun(() => null).pipe(
              Effect.andThen(
                PubSub.publish(notices, {
                  type: "error",
                  title: input.m(msg("Could not update everything")),
                  description: String(cause),
                }),
              ),
            ),
          ),
        ),
      );
    }),
    postponeRestart: Effect.suspend(() =>
      postpone === null ? Effect.void : Deferred.succeed(postpone, undefined).pipe(Effect.asVoid),
    ),
    retryFailed: Effect.fn("UpdateEverything.retryFailed")(function* (m) {
      const run = yield* SubscriptionRef.get(runRef);
      const machines = yield* machinesNow;
      const pending: Array<{ target: ServerUpdateTarget; providerFailure: string | null }> = [];
      for (const machine of run?.machines ?? []) {
        if (machine.result !== "failed") continue;
        const target = machine.server ?? resolveRestoredRetry(machine, machines, m);
        if (target === null) continue;
        const targetVersion =
          target === "current" ? machine.handedOffVersion : target.targetVersion;
        const config = machines.find(
          (entry) => entry.environmentId === machine.environmentId,
        )?.serverConfig;
        // The host rejects a same-version update; a server already on the target is done.
        if (
          targetVersion !== null &&
          config != null &&
          !serverIsBehind(config.environment.serverVersion, targetVersion)
        ) {
          yield* settle(machine.environmentId, machine.providerFailure, { serverUpdated: true });
        } else if (target !== "current") {
          pending.push({ target, providerFailure: machine.providerFailure });
        }
      }
      const retried = new Map(pending.map(({ target }) => [target.environmentId, target]));
      const startedAt = yield* Clock.currentTimeMillis;
      yield* updateMachines((machine) => {
        const target = retried.get(machine.environmentId);
        return target === undefined
          ? machine
          : {
              ...machine,
              server: target,
              handedOffVersion: null,
              result: null,
              failure: null,
              startedAt,
            };
      });
      for (const { target, providerFailure } of pending) {
        yield* inScope(
          fleet
            .updateServer(target, m)
            .pipe(
              Effect.flatMap((outcome) =>
                settle(
                  target.environmentId,
                  outcome.status === "updated"
                    ? providerFailure
                    : outcome.status === "failed"
                      ? outcome.message
                      : m(msg("Could not start the update")),
                  { serverUpdated: outcome.status === "updated" },
                ),
              ),
            ),
        );
      }
    }),
    dismissSettled: setRun(
      (run) =>
        run &&
        closeFinishedUpdateRun({
          ...run,
          machines: run.machines.filter((machine) => machine.result === null),
        }),
    ),
    restartToInstall: Effect.fn("UpdateEverything.restartToInstall")(function* (m) {
      const current = yield* host.updateState.pipe(Stream.runHead);
      const version = Option.match(current, {
        onNone: () => null,
        onSome: (state) => state.downloadedVersion ?? state.availableVersion,
      });
      yield* saveResult({
        localVersion: version,
        updatedServers: 0,
        updatedProviders: 0,
        failures: [],
        restarting: [],
      });
      const failures: Array<string> = [];
      const installed = yield* installLocal((title, description) => {
        failures.push(`${title}: ${description}`);
      }, m);
      if (installed) return;
      yield* savedResult.remove;
      if (failures.length > 0) {
        yield* PubSub.publish(notices, {
          type: "error",
          title: m(msg("Could not install update")),
          description: failures.join("\n"),
        });
      }
    }),
    restoreAfterLaunch: Effect.fn("UpdateEverything.restoreAfterLaunch")(function* (m) {
      if (restored) return;
      restored = true;
      const saved = yield* savedResult.get;
      yield* savedResult.remove;
      if (
        Option.isNone(saved) ||
        (yield* Clock.currentTimeMillis) - saved.value.savedAt >= SAVED_RESULT_MAX_AGE_MS
      ) {
        return;
      }
      const appVersion = import.meta.env.APP_VERSION as string | undefined;
      const handedOffServers = saved.value.handedOff ?? [];
      yield* notify(
        { ...saved.value, restarting: handedOffServers.map((server) => server.label) },
        appVersion ?? saved.value.localVersion ?? "",
        m,
      );
      yield* inScope(
        followHandedOff(handedOffServers, saved.value.trackSwitch === true, appVersion ?? "", m),
      );
    }),
  });
});

export const layer = Layer.effect(UpdateEverything, make);

/** For tests: the run over a given fleet and desktop bridge. */
export const layerFor = (
  fleet: Layer.Layer<UpdateFleet>,
  host: Layer.Layer<DesktopHost.DesktopHost>,
) =>
  // Fresh: the app layer already built `layer` once over the memory fleet.
  Layer.fresh(layer).pipe(Layer.provideMerge(fleet), Layer.provideMerge(host));
