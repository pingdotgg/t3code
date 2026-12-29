import {
  ServerRestartingError,
  ServerSelfUpdateError,
  type ServerScheduledUpdate,
  type ServerSelfUpdateInput,
} from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as KeepAwake from "../background/KeepAwake.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import { RestartGate } from "../restartGate.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";

// A parent woken by its child, or a workflow's next step, starts moments after the last turn ends.
const IDLE_SETTLE = Duration.seconds(5);
// Enough for a command to finish. A scheduled task's check script can keep the gate for a minute.
const GATE_WAIT = Duration.seconds(1);

type Blockers = Effect.Success<typeof KeepAwake.restartBlockers>;
type Update = ServerSelfUpdate.ServerSelfUpdate["Service"]["update"];
type UpdateResult = Effect.Success<ReturnType<Update>>;

export class ScheduledServerUpdate extends Context.Service<
  ScheduledServerUpdate,
  {
    /** `ServerSelfUpdate.update`, except that `waitForWork` holds the restart until it cuts nothing off. */
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: Parameters<Update>[1],
    ) => ReturnType<Update>;
    /** A client's "restart now" for the desktop app. Returns only if it fails. */
    readonly commitDesktopUpdate: ServerSelfUpdate.ServerSelfUpdate["Service"]["commitDesktopUpdate"];
    /** The update waiting to restart this server, or whose restart failed. */
    readonly scheduled: Stream.Stream<ServerScheduledUpdate | null>;
    /** Fails once the server is restarting. */
    readonly cancel: Effect.Effect<void, ServerRestartingError>;
  }
>()("t3/cloud/scheduledUpdate/ScheduledServerUpdate") {}

export const make = Effect.fn("cloud.scheduled_server_update.make")(function* () {
  const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const restartGate = yield* RestartGate;
  const desktop = (yield* ServerConfig.ServerConfig).mode === "desktop";
  const sql = yield* SqlClient.SqlClient;
  const serverScope = yield* Effect.scope;
  const scheduled = yield* SubscriptionRef.make<ServerScheduledUpdate | null>(null);
  const waiter = yield* FiberHandle.make();
  // One request or Cancel at a time, so neither lands between scheduling an update and waiting for it.
  const requests = yield* Semaphore.make(1);
  /** Past the last check. Only a failure gets the server back from here. */
  let restarting = false;
  /** Cancel or a newer request replaces it, so an older one can no longer restart the server. */
  let wanted: ServerSelfUpdateInput | null = null;
  /** What a client may still commit to restart the desktop app now. */
  let clientToken: string | undefined;
  const revokeClientToken = Effect.suspend(() => {
    const token = clientToken;
    clientToken = undefined;
    return token === undefined ? Effect.void : desktopAppUpdate.release(token);
  });
  const blockerChanges = yield* KeepAwake.restartBlockerChanges;
  const readBlockers = KeepAwake.restartBlockers.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError(
      (cause) => new ServerSelfUpdateError({ reason: "Could not check for running work.", cause }),
    ),
  );

  const publishFailure = (request: ServerSelfUpdateInput, failure: string) =>
    SubscriptionRef.update(scheduled, (current) => ({
      request,
      targetVersion: current?.targetVersion ?? request.targetVersion,
      threads: 0,
      needsInput: 0,
      failure,
    }));

  /**
   * Prepares the update, then restarts with the gate held, so nothing can start between the last
   * check for work and the server stopping. Returns the threads it found working instead, or none
   * when the gate is taken: a request waits here before anyone sees it or can call it off.
   * `now` restarts over them, as any other restart would.
   */
  const install = Effect.fn("ScheduledServerUpdate.install")(function* (
    request: ServerSelfUpdateInput,
    reportProgress: NonNullable<Parameters<Update>[1]> = () => Effect.void,
    now = false,
  ): Effect.fn.Return<UpdateResult | Blockers, ServerSelfUpdateError> {
    const gate = yield* Scope.make();
    let blockers: Blockers | undefined;
    const holdUnlessBusy = Effect.gen(function* () {
      if (!now) {
        const held = yield* restartGate.pause.pipe(
          Scope.provide(gate),
          Effect.timeoutOption(GATE_WAIT),
        );
        const current = yield* readBlockers;
        if (Option.isNone(held) || current.threads > 0) {
          blockers = current;
          return yield* new ServerSelfUpdateError({ reason: "Threads are still working." });
        }
      }
      if (wanted !== request) return yield* Effect.interrupt;
      restarting = true;
    });
    const restart = desktop
      ? selfUpdate.update(request, reportProgress).pipe(
          Effect.flatMap((prepared) => {
            const token = prepared.desktopUpdateToken;
            if (token === undefined) return Effect.succeed(prepared);
            return holdUnlessBusy.pipe(
              Effect.onError(() => desktopAppUpdate.release(token)),
              Effect.andThen(desktopAppUpdate.commit(token)),
            );
          }),
        )
      : selfUpdate.update(request, (stage) =>
          // The service hands off to its launcher right after reporting this.
          Effect.andThen(
            reportProgress(stage),
            stage === "installing" ? holdUnlessBusy : Effect.void,
          ),
        );
    return yield* restart.pipe(
      Effect.catch((error) =>
        blockers === undefined ? Effect.fail(error) : Effect.succeed(blockers),
      ),
      Effect.onExit((exit) => {
        const release = Effect.suspend(() => {
          restarting = false;
          return Scope.close(gate, exit);
        });
        if (!restarting) return release;
        // The launcher stops this server however long its database copy takes, unless it died.
        if (Exit.isSuccess(exit)) {
          return launcher.disconnected.pipe(
            Effect.andThen(
              publishFailure(
                request,
                "The service launcher stopped before it restarted this server. Restart the T3 Code service.",
              ),
            ),
            Effect.andThen(release),
            Effect.forkIn(serverScope),
          );
        }
        // Only the server stopping interrupts a restart.
        return Cause.hasInterruptsOnly(exit.cause) ? Effect.void : release;
      }),
    );
  });

  const installWhenIdle = Effect.fnUntraced(
    function* (request: ServerSelfUpdateInput) {
      while (true) {
        yield* blockerChanges.pipe(
          Stream.tap((blockers) =>
            SubscriptionRef.update(scheduled, (current) => current && { ...current, ...blockers }),
          ),
          Stream.map(({ threads }) => threads === 0),
          Stream.changes,
          Stream.switchMap((idle) =>
            idle
              ? Stream.fromEffect(
                  Effect.sleep(IDLE_SETTLE).pipe(Effect.andThen(Effect.scoped(restartGate.pause))),
                )
              : Stream.empty,
          ),
          Stream.runHead,
        );
        yield* revokeClientToken;
        if ("threads" in (yield* install(request))) continue;
        // By now a desktop track switch can have nothing newer to install.
        return yield* restarting ? Effect.void : SubscriptionRef.set(scheduled, null);
      }
    },
    (effect, request) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning("A scheduled server update failed.", { reason: error.message }).pipe(
            Effect.andThen(
              publishFailure(
                request,
                error._tag === "ServerSelfUpdateError" ? error.reason : error.message,
              ),
            ),
          ),
        ),
      ),
  );

  const scheduleRestart = Effect.fnUntraced(function* (update: ServerScheduledUpdate) {
    wanted = update.request;
    yield* SubscriptionRef.set(scheduled, update);
    yield* FiberHandle.run(waiter, installWhenIdle(update.request));
  });

  /** Fails once it is too late: nothing may interrupt a restart halfway. */
  const clear = Effect.suspend(() => {
    if (restarting) return Effect.fail(new ServerRestartingError());
    wanted = null;
    return FiberHandle.clear(waiter).pipe(
      Effect.andThen(revokeClientToken),
      Effect.andThen(SubscriptionRef.set(scheduled, null)),
    );
  });

  /** Clears the way for another restart, and returns what puts the update that waited back. */
  const takeOver = Effect.gen(function* () {
    const replaced = yield* SubscriptionRef.get(scheduled);
    yield* clear.pipe(
      Effect.mapError(({ message }) => new ServerSelfUpdateError({ reason: message })),
    );
    return replaced === null || replaced.failure !== undefined
      ? Effect.void
      : scheduleRestart(replaced);
  });

  const prepareRestart: ScheduledServerUpdate["Service"]["update"] = Effect.fn(
    "ScheduledServerUpdate.prepareRestart",
  )(function* (input, reportProgress = () => Effect.void) {
    const { waitForWork = false, ...request } = input;
    // The client commits this one itself.
    if (desktop && !waitForWork) return yield* selfUpdate.update(request, reportProgress);
    wanted = request;
    let prepared: UpdateResult = { targetVersion: request.targetVersion, method: "boot-service" };
    let blockers: Blockers;
    if (desktop) {
      // The desktop app holds a prepared update for one request. It restarts on this server's word,
      // not the client's, so let go of it and prepare again once idle; the download stays.
      const { desktopUpdateToken, ...result } = yield* selfUpdate.update(request, reportProgress);
      if (desktopUpdateToken === undefined) return result;
      yield* desktopAppUpdate.release(desktopUpdateToken);
      prepared = result;
      blockers = yield* readBlockers;
    } else {
      const installed = yield* install(request, reportProgress, !waitForWork);
      if (!("threads" in installed)) return installed;
      blockers = installed;
    }
    const { targetVersion } = prepared;
    yield* scheduleRestart({ request, targetVersion, ...blockers });
    yield* Effect.logInfo("Server update restarts once idle.", { targetVersion, ...blockers });
    return { ...prepared, scheduled: true };
  });

  // Asking again replaces the update that waits; without `waitForWork` that is "restart now".
  const requestRestart: ScheduledServerUpdate["Service"]["update"] = Effect.fnUntraced(function* (
    input,
    reportProgress,
  ) {
    const putBack = yield* takeOver;
    return yield* prepareRestart(input, reportProgress).pipe(
      Effect.tapError(() => putBack),
      // Its client may never commit a desktop restart.
      Effect.tap(({ desktopUpdateToken }) => {
        clientToken = desktopUpdateToken;
        return desktopUpdateToken === undefined ? Effect.void : putBack;
      }),
    );
  }, requests.withPermits(1));

  /** The desktop restart a client committed. */
  let committed:
    | { readonly token: string; readonly result: Fiber.Fiber<never, ServerSelfUpdateError> }
    | undefined;
  const commitDesktopUpdate = Effect.fnUntraced(
    function* (token: string) {
      // A client that reconnects before the app quits asks again.
      if (committed?.token === token) return committed.result;
      // Refused here: the desktop app can read this before the message that revoked it.
      if (clientToken !== token) {
        return yield* new ServerSelfUpdateError({
          reason: "This desktop update is no longer prepared.",
        });
      }
      clientToken = undefined;
      const putBack = yield* takeOver;
      restarting = true;
      const result = yield* selfUpdate.commitDesktopUpdate(token).pipe(
        Effect.tapError(() =>
          Effect.suspend(() => {
            restarting = false;
            committed = undefined;
            return putBack;
          }).pipe(requests.withPermits(1)),
        ),
        Effect.forkIn(serverScope),
      );
      committed = { token, result };
      return result;
    },
    requests.withPermits(1),
    Effect.flatMap(Fiber.join),
  );

  // A client that goes away must not interrupt a restart, or calling one off, halfway.
  const outliveClient = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.forkIn(serverScope), Effect.flatMap(Fiber.join));

  return ScheduledServerUpdate.of({
    update: Effect.fn("ScheduledServerUpdate.update")((input, reportProgress) =>
      input.stageOnly === true
        ? selfUpdate.update(input, reportProgress)
        : outliveClient(requestRestart(input, reportProgress)),
    ),
    scheduled: SubscriptionRef.changes(scheduled).pipe(Stream.changes),
    commitDesktopUpdate: Effect.fn("ScheduledServerUpdate.commitDesktopUpdate")((token) =>
      outliveClient(commitDesktopUpdate(token)),
    ),
    cancel: outliveClient(clear.pipe(requests.withPermits(1))).pipe(
      Effect.withSpan("ScheduledServerUpdate.cancel"),
    ),
  });
});

export const layer = Layer.effect(ScheduledServerUpdate, make());
