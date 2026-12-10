import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  type AuthClientSession,
  type DesktopQuietRestartBlocker,
  type DesktopQuietRestartProbeRequest,
  type DesktopTelemetryQuietRestartProbeResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { ACTIVE_RUN_STATUSES } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as DesktopUpdateMarker from "./DesktopUpdateMarker.ts";
import * as Admission from "./QuietRestartAdmission.ts";

/**
 * True while a provider thread still reports native background tasks. A root run can complete
 * with such a task live, and a restart would interrupt it, so the idle quorum counts it as a run.
 */
const queryHasLiveBackgroundTask = (sql: SqlClient.SqlClient) =>
  sql<{ readonly active: number }>`
    SELECT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_threads
      WHERE CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
    ) AS active
  `.pipe(Effect.map((rows) => rows[0]?.active === 1));

// A waiting run still owns its provider turn, so it counts, unlike for the sleep inhibitor.
const queryHasActiveRun = (sql: SqlClient.SqlClient) =>
  sql<{ readonly active: number }>`
    SELECT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE status IN ${sql.in(ACTIVE_RUN_STATUSES)}
    ) AS active
  `.pipe(Effect.map((rows) => rows[0]?.active === 1));

/**
 * True while any work a restart would cut off is live: active runs, recorded background tasks,
 * and work the live provider processes report but may not record (Codex background commands,
 * Claude native subagents).
 */
export const queryHasActiveWork = (
  sql: SqlClient.SqlClient,
  sessions: Pick<ProviderSessionManager.ProviderSessionManagerV2Shape, "hasPendingBackgroundWork">,
) =>
  Effect.all(
    [queryHasActiveRun(sql), queryHasLiveBackgroundTask(sql), sessions.hasPendingBackgroundWork],
    { concurrency: "unbounded" },
  ).pipe(Effect.map((active) => active.some(Boolean)));

type QuietRestartProbeDecision = Omit<DesktopTelemetryQuietRestartProbeResult, "version" | "type">;

/**
 * Every connected client except this desktop shell, whose grants alone carry the
 * "desktop-bootstrap" subject (see PairingGrantStore). Loopback is not enough: another machine's
 * desktop arrives on loopback through its own SSH tunnel, and so does a local paired browser.
 */
export function isOtherConnectedClientSession(session: AuthClientSession): boolean {
  return session.connected && session.subject !== "desktop-bootstrap";
}

export class QuietRestartGate extends Context.Service<
  QuietRestartGate,
  {
    readonly probe: (
      request: DesktopQuietRestartProbeRequest,
    ) => Effect.Effect<QuietRestartProbeDecision>;
    readonly releaseLease: (requestId: string) => Effect.Effect<void>;
    /** Emits on every refused probe. */
    readonly refusals: Stream.Stream<void>;
    /**
     * True at most once per refused probe, when the server has become idle. Samples nothing
     * while no refused probe waits, so "Notify only" desktops pay nothing per event.
     */
    readonly takeIdleAfterRefusal: Effect.Effect<boolean>;
  }
>()("t3/desktopUpdate/QuietRestartGate") {}

export interface QuietRestartGateDeps {
  readonly hasActiveRun: Effect.Effect<boolean>;
  readonly remoteClientCount: Effect.Effect<number>;
  readonly hasRunningTerminalSubprocess: Effect.Effect<boolean>;
  readonly publishUpdateMarker: Effect.Effect<void>;
}

export const makeWithDeps = Effect.fn("desktopUpdate.quietRestartGate.makeWithDeps")(function* (
  deps: QuietRestartGateDeps,
  admission?: Admission.QuietRestartAdmission["Service"],
) {
  const fence = admission ?? (yield* Admission.make());
  const { mutex, lease, inFlight } = fence;
  const awaitingIdle = yield* SubscriptionRef.make(false);

  const sample = Effect.all(
    [deps.hasActiveRun, deps.remoteClientCount, deps.hasRunningTerminalSubprocess],
    { concurrency: "unbounded" },
  );
  const sampleForProbe = Effect.gen(function* () {
    const work = yield* Ref.get(inFlight);
    // Work can hold a transaction or enter another admission path before it finishes.
    if (work.active_run || work.remote_client || work.terminal_process) {
      return [work.active_run > 0, work.remote_client, work.terminal_process > 0] as const;
    }
    return yield* sample;
  });
  const isServerIdle = sample.pipe(
    Effect.map(([run, clients, terminal]) => !run && clients === 0 && !terminal),
  );

  // Grants a full restart lease only when nothing is active; the lease closes admission until
  // the process exits or the desktop releases it.
  const probe: QuietRestartGate["Service"]["probe"] = Effect.fn(
    "desktopUpdate.quietRestartGate.probe",
  )(function* (request) {
    const decision = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const heldBy = yield* Ref.get(lease);
        const [hasActiveRun, remoteClientCount, hasRunningTerminalSubprocess] =
          yield* sampleForProbe;
        const blockers: DesktopQuietRestartBlocker[] = [];
        if (hasActiveRun || (heldBy !== null && heldBy !== request.requestId)) {
          blockers.push("active_run");
        }
        if (remoteClientCount > 0) blockers.push("remote_client");
        if (hasRunningTerminalSubprocess) blockers.push("terminal_process");
        const admitted = blockers.length === 0;
        if (admitted) {
          yield* Ref.set(lease, request.requestId);
          yield* deps.publishUpdateMarker.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not publish update-in-progress marker for quiet restart", {
                cause: String(cause),
              }),
            ),
          );
        }
        return { requestId: request.requestId, admitted, blockers };
      }),
    );
    yield* SubscriptionRef.set(awaitingIdle, !decision.admitted);
    return decision;
  });

  return QuietRestartGate.of({
    probe,
    releaseLease: fence.releaseLease,
    refusals: SubscriptionRef.changes(awaitingIdle).pipe(
      Stream.filter((awaiting) => awaiting),
      Stream.as(undefined),
    ),
    takeIdleAfterRefusal: Effect.gen(function* () {
      if (!(yield* SubscriptionRef.get(awaitingIdle))) return false;
      if (!(yield* isServerIdle)) return false;
      return yield* SubscriptionRef.modify(awaitingIdle, (awaiting) => [awaiting, false]);
    }),
  });
});

/** Pushes idle=true to the desktop once after each refused probe, when the server goes idle. */
export const runIdleStateSync = Effect.fn("desktopUpdate.quietRestartGate.runIdleStateSync")(
  function* <E = never>(options: {
    readonly gate: QuietRestartGate["Service"];
    readonly triggers: ReadonlyArray<Stream.Stream<void, E>>;
    readonly notifyIdle: Effect.Effect<void>;
  }) {
    // The refusal itself is a trigger, so work that ended during the probe is not missed.
    yield* Stream.mergeAll([...options.triggers, options.gate.refusals], {
      concurrency: "unbounded",
    }).pipe(
      Stream.runForEach(() =>
        options.gate.takeIdleAfterRefusal.pipe(
          Effect.flatMap((idle) => (idle ? options.notifyIdle : Effect.void)),
        ),
      ),
    );
  },
);

export const layer = Layer.effect(
  QuietRestartGate,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const sessionStore = yield* SessionStore.SessionStore;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
    const admission = yield* Admission.QuietRestartAdmission;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const runtimeDir = path.join(config.baseDir, "runtime");
    const markerFile = path.join(runtimeDir, DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE);

    const gate = yield* makeWithDeps(
      {
        hasActiveRun: queryHasActiveWork(sql, providerSessions).pipe(
          Effect.orElseSucceed(() => true),
        ),
        remoteClientCount: sessionStore.listActive().pipe(
          Effect.map((sessions) => sessions.filter(isOtherConnectedClientSession).length),
          Effect.orElseSucceed(() => 1),
        ),
        hasRunningTerminalSubprocess: terminalManager.hasBusyTerminal,
        publishUpdateMarker: fileSystem.makeDirectory(runtimeDir, { recursive: true }).pipe(
          Effect.andThen(DesktopUpdateMarker.publish(markerFile)),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not publish update-in-progress marker for quiet restart", {
              cause: String(cause),
            }),
          ),
        ),
      },
      admission,
    );

    if (config.mode === "desktop" && config.desktopTelemetryControlFd !== undefined) {
      yield* receiver.quietRestartRequests.pipe(
        Stream.runForEach((request) => {
          if (request.type === "quietRestartRelease") return gate.releaseLease(request.requestId);
          return gate.probe(request).pipe(
            Effect.flatMap((result) => receiver.sendQuietRestartProbeResult(result)),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to handle quiet restart probe", { cause: String(cause) }),
            ),
          );
        }),
        Effect.forkScoped,
      );

      // Any thread event can end the wait: runs, task rosters, and the turn items and subagents
      // through which providers report background work that is not on the roster. A busy run
      // streams many events, so a waiting desktop is checked once they go quiet.
      const threadChanges = Stream.unwrap(
        events.latestApplicationSequence.pipe(
          Effect.map((afterSequence) =>
            events
              .streamApplicationEvents({ afterSequence })
              .pipe(Stream.as(undefined), Stream.debounce(Duration.millis(500))),
          ),
          Effect.orElseSucceed(() => Stream.empty),
        ),
      );
      const sessionChanges = sessionStore.streamChanges.pipe(Stream.as(undefined));
      // Terminal activity and exit events carry subprocess state changes that runs and sessions miss.
      const terminalChanges = Stream.callback<void>((queue) =>
        Effect.acquireRelease(
          terminalManager.subscribeBusyChanges(() => {
            Queue.offerUnsafe(queue, undefined);
          }),
          (unsubscribe) => Effect.sync(unsubscribe),
        ),
      );

      yield* runIdleStateSync({
        gate,
        triggers: [threadChanges, sessionChanges, terminalChanges],
        notifyIdle: receiver.sendQuietRestartIdle.pipe(Effect.ignore),
      }).pipe(Effect.forkScoped);
    }

    return gate;
  }),
);
