import {
  DESKTOP_BACKEND_IDLE_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  ORCHESTRATION_PROTOCOL_VERSION,
  type AuthClientSession,
  type DesktopQuietRestartBlocker,
  type DesktopQuietRestartProbeRequest,
  type DesktopTelemetryQuietRestartProbeResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };
import * as SessionStore from "../auth/SessionStore.ts";
import { queryHasActiveRun } from "../background/KeepAwake.ts";
import * as ServerConfig from "../config.ts";
import * as LauncherWatch from "../launcherWatch.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as DesktopUpdateMarker from "./DesktopUpdateMarker.ts";
import * as Admission from "./QuietRestartAdmission.ts";

const encodeBackendIdleMarker = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      pid: Schema.Int,
      idle: Schema.Boolean,
      updatedAt: Schema.Number,
    }),
  ),
);

const ROLLOVER_REQUEST_ID = "backend-rollover";

/**
 * True while a provider thread still reports native background tasks. A root run can complete
 * with such a task live, and a restart would interrupt it, so the idle quorum counts it as a run.
 */
export const queryHasLiveBackgroundTask = (sql: SqlClient.SqlClient) =>
  sql<{ readonly active: number }>`
    SELECT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_threads
      WHERE CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
    ) AS active
  `.pipe(Effect.map((rows) => rows[0]?.active === 1));

export type QuietRestartProbeDecision = Omit<
  DesktopTelemetryQuietRestartProbeResult,
  "version" | "type"
>;

export interface QuietRestartQuorumInputs {
  readonly requestId: string;
  readonly targetProtocolVersion: number;
  readonly allowUiOnlyDetach: boolean;
  readonly serverVersion: string;
  readonly serverProtocolVersion: number;
  readonly hasActiveRun: boolean;
  readonly remoteClientCount: number;
  readonly hasRunningTerminalSubprocess: boolean;
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const normalized = address.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "::ffff:127.0.0.1" ||
    normalized === "localhost"
  );
}

/**
 * Distinguishes connected remote devices (mobile/tablet, T3 Connect / DPoP, peer links,
 * and non-loopback sessions) from the local desktop shell's loopback session.
 */
export function isRemoteConnectedClientSession(session: AuthClientSession): boolean {
  if (!session.connected) return false;
  if (session.client.deviceType === "mobile" || session.client.deviceType === "tablet") {
    return true;
  }
  if (session.method === "dpop-access-token") {
    return true;
  }
  if (session.client.ipAddress !== undefined && !isLoopbackAddress(session.client.ipAddress)) {
    return true;
  }
  return false;
}

/** Pure decision logic for Phase 1 (full idle quorum) and Phase 2 (protocol-compatible UI-only detach). */
export function evaluateQuietRestartQuorum(
  input: QuietRestartQuorumInputs,
): QuietRestartProbeDecision {
  const blockers: DesktopQuietRestartBlocker[] = [];
  if (input.hasActiveRun) blockers.push("active_run");
  if (input.remoteClientCount > 0) blockers.push("remote_client");
  if (input.hasRunningTerminalSubprocess) blockers.push("terminal_process");

  if (blockers.length === 0) {
    return {
      requestId: input.requestId,
      admitted: true,
      mode: "full",
      blockers: [],
      serverVersion: input.serverVersion,
      serverProtocolVersion: input.serverProtocolVersion,
      pendingBackendRollover: false,
    };
  }

  if (input.allowUiOnlyDetach) {
    if (input.targetProtocolVersion === input.serverProtocolVersion) {
      return {
        requestId: input.requestId,
        admitted: true,
        mode: "ui-only",
        blockers,
        serverVersion: input.serverVersion,
        serverProtocolVersion: input.serverProtocolVersion,
        pendingBackendRollover: true,
      };
    }
    blockers.push("protocol_incompatible");
  }

  return {
    requestId: input.requestId,
    admitted: false,
    mode: null,
    blockers,
    serverVersion: input.serverVersion,
    serverProtocolVersion: input.serverProtocolVersion,
    pendingBackendRollover: false,
  };
}

export class QuietRestartGate extends Context.Service<
  QuietRestartGate,
  {
    readonly probe: (
      request: DesktopQuietRestartProbeRequest,
    ) => Effect.Effect<QuietRestartProbeDecision>;
    readonly releaseLease: (requestId: string) => Effect.Effect<void>;
    readonly commitBackendHandoff: (detached: boolean) => Effect.Effect<void>;
    readonly acquireRolloverFence: () => Effect.Effect<boolean>;
    readonly releaseRolloverFence: () => Effect.Effect<void>;
    readonly isDraining: Effect.Effect<boolean>;
    readonly pendingBackendRollover: Effect.Effect<boolean>;
    readonly pendingBackendRolloverChanges: Stream.Stream<boolean>;
    readonly isServerIdle: Effect.Effect<boolean>;
  }
>()("t3/desktopUpdate/QuietRestartGate") {}

export interface QuietRestartGateDeps {
  readonly hasActiveRun: Effect.Effect<boolean>;
  readonly remoteClientCount: Effect.Effect<number>;
  readonly hasRunningTerminalSubprocess: Effect.Effect<boolean>;
  readonly publishUpdateMarker: Effect.Effect<void>;
  readonly serverVersion?: string;
  readonly serverProtocolVersion?: number;
}

export const makeWithDeps = Effect.fn("desktopUpdate.quietRestartGate.makeWithDeps")(function* (
  deps: QuietRestartGateDeps,
  admission?: Admission.QuietRestartAdmission["Service"],
) {
  const fence = admission ?? (yield* Admission.make());
  const { mutex, lease, inFlight, isDraining } = fence;
  const pendingBackendRolloverRef = yield* SubscriptionRef.make(false);
  const pendingUiOnlyProbeRef = yield* Ref.make<string | null>(null);
  const backendHandoffCommittedRef = yield* Ref.make(false);
  const serverVersion = deps.serverVersion ?? packageJson.version;
  const serverProtocolVersion = deps.serverProtocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION;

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

  const probe: QuietRestartGate["Service"]["probe"] = Effect.fn(
    "desktopUpdate.quietRestartGate.probe",
  )(function* (request) {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const heldBy = yield* Ref.get(lease);
        const [hasActiveRun, remoteClientCount, hasRunningTerminalSubprocess] =
          yield* sampleForProbe;

        const decision = evaluateQuietRestartQuorum({
          requestId: request.requestId,
          targetProtocolVersion: request.targetProtocolVersion,
          allowUiOnlyDetach: heldBy === null && request.allowUiOnlyDetach,
          serverVersion,
          serverProtocolVersion,
          hasActiveRun: hasActiveRun || (heldBy !== null && heldBy !== request.requestId),
          remoteClientCount,
          hasRunningTerminalSubprocess,
        });

        if (decision.admitted && decision.mode === "full") {
          yield* Ref.set(lease, request.requestId);
          yield* Ref.set(pendingUiOnlyProbeRef, null);
          yield* Ref.set(backendHandoffCommittedRef, false);
          yield* SubscriptionRef.set(pendingBackendRolloverRef, false);
          yield* deps.publishUpdateMarker.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not publish update-in-progress marker for quiet restart", {
                cause: String(cause),
              }),
            ),
          );
        } else if (decision.admitted && decision.mode === "ui-only") {
          yield* Ref.set(pendingUiOnlyProbeRef, request.requestId);
          yield* SubscriptionRef.set(pendingBackendRolloverRef, true);
        }

        return decision;
      }),
    );
  });

  const releaseLease: QuietRestartGate["Service"]["releaseLease"] = Effect.fn(
    "desktopUpdate.quietRestartGate.releaseLease",
  )(function* (requestId) {
    yield* fence.releaseLease(requestId);
    yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        if ((yield* Ref.get(pendingUiOnlyProbeRef)) !== requestId) return;
        yield* Ref.set(pendingUiOnlyProbeRef, null);
        if (!(yield* Ref.get(backendHandoffCommittedRef))) {
          // Leave any active rollover fence to holdRolloverFence/syncIdleMarker so the idle
          // marker is withdrawn before admission reopens.
          yield* SubscriptionRef.set(pendingBackendRolloverRef, false);
        }
      }),
    );
  });

  const commitBackendHandoff: QuietRestartGate["Service"]["commitBackendHandoff"] = Effect.fn(
    "desktopUpdate.quietRestartGate.commitBackendHandoff",
  )(function* (detached) {
    yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        if (detached) {
          yield* Ref.set(backendHandoffCommittedRef, true);
          yield* SubscriptionRef.set(pendingBackendRolloverRef, true);
          return;
        }
        yield* Ref.set(backendHandoffCommittedRef, false);
        yield* Ref.set(pendingUiOnlyProbeRef, null);
        // Leave any active rollover fence to holdRolloverFence/syncIdleMarker so the idle
        // marker is withdrawn before admission reopens.
        yield* SubscriptionRef.set(pendingBackendRolloverRef, false);
      }),
    );
  });

  const acquireRolloverFence: QuietRestartGate["Service"]["acquireRolloverFence"] = Effect.fn(
    "desktopUpdate.quietRestartGate.acquireRolloverFence",
  )(function* () {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const heldBy = yield* Ref.get(lease);
        if (heldBy !== null) return heldBy === ROLLOVER_REQUEST_ID;
        const [hasActiveRun, remoteClientCount, hasRunningTerminalSubprocess] =
          yield* sampleForProbe;
        if (hasActiveRun || remoteClientCount > 0 || hasRunningTerminalSubprocess) return false;
        yield* Ref.set(lease, ROLLOVER_REQUEST_ID);
        return true;
      }),
    );
  });

  const releaseRolloverFence: QuietRestartGate["Service"]["releaseRolloverFence"] = Effect.fn(
    "desktopUpdate.quietRestartGate.releaseRolloverFence",
  )(function* () {
    yield* fence.releaseLease(ROLLOVER_REQUEST_ID);
  });

  return QuietRestartGate.of({
    probe,
    releaseLease,
    commitBackendHandoff,
    acquireRolloverFence,
    releaseRolloverFence,
    isDraining,
    pendingBackendRollover: SubscriptionRef.get(pendingBackendRolloverRef),
    pendingBackendRolloverChanges: SubscriptionRef.changes(pendingBackendRolloverRef).pipe(
      Stream.changes,
    ),
    isServerIdle,
  });
});

// The desktop polls the idle marker every 2s, then waits out its home-ownership release grace
// after SIGTERM, so a rollover in progress stays inside this bound before the fence re-arms.
const ROLLOVER_FENCE_HOLD_TIMEOUT = Duration.seconds(30);
const ROLLOVER_FENCE_RETRY_INTERVAL = Duration.seconds(1);

export const makeIdleMarkerSync = Effect.fn("desktopUpdate.quietRestartGate.makeIdleMarkerSync")(
  function* <E = never>(options: {
    readonly gate: QuietRestartGate["Service"];
    readonly publishIdleMarker: Effect.Effect<void>;
    readonly removeIdleMarker: Effect.Effect<void, E>;
    readonly holdTimeout?: Duration.Input;
    readonly retryInterval?: Duration.Input;
  }) {
    const { gate, publishIdleMarker, removeIdleMarker } = options;
    const holdTimeout = options.holdTimeout ?? ROLLOVER_FENCE_HOLD_TIMEOUT;
    const retryInterval = options.retryInterval ?? ROLLOVER_FENCE_RETRY_INTERVAL;
    const rolloverHold = yield* FiberHandle.make<void>();

    // The marker authorizes the desktop to SIGTERM this backend, so a failed removal keeps the
    // rollover fence held and retries until the marker is gone.
    const withdrawIdleMarker = removeIdleMarker.pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("Could not remove backend idle marker; keeping rollover fence held", {
          cause: String(cause),
        }),
      ),
      Effect.retry(Schedule.spaced(retryInterval)),
    );

    // Retry while a rollover stays pending and idle: admission.inFlight blocks acquireRolloverFence
    // without flipping isServerIdle, so Stream.changes will not re-emit once transient work finishes.
    const retryRolloverFence = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(retryInterval);
        const [pendingRollover, idle] = yield* Effect.all(
          [gate.pendingBackendRollover, gate.isServerIdle],
          { concurrency: "unbounded" },
        );
        if (!pendingRollover || !idle) return false;
        if (yield* gate.acquireRolloverFence()) {
          yield* publishIdleMarker;
          return true;
        }
      }
    });

    // The published marker authorizes the desktop to SIGTERM this backend, so the fence stays
    // held through the rollover; the hold first withdraws the marker, then re-arms only if the
    // backend is still idle so work refused in the meantime is retried.
    const holdRolloverFence = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(holdTimeout);
        yield* withdrawIdleMarker;
        yield* gate.releaseRolloverFence();
        const [pendingRollover, idle] = yield* Effect.all(
          [gate.pendingBackendRollover, gate.isServerIdle],
          { concurrency: "unbounded" },
        );
        if (!pendingRollover || !idle) return;
        if (yield* gate.acquireRolloverFence()) {
          yield* publishIdleMarker;
          continue;
        }
        if (!(yield* retryRolloverFence)) return;
      }
    });

    const retryAndHoldRolloverFence = Effect.gen(function* () {
      if (yield* retryRolloverFence) {
        yield* holdRolloverFence;
      }
    });

    return Effect.fn("desktopUpdate.quietRestartGate.syncIdleMarker")(function* (idle: boolean) {
      yield* Effect.gen(function* () {
        const pendingRollover = yield* gate.pendingBackendRollover;
        if (!pendingRollover || !idle) {
          // Withdraw the marker before re-opening admission: a release listener can re-start
          // refused work, and the marker authorizes the desktop to SIGTERM this backend.
          yield* FiberHandle.clear(rolloverHold);
          const removed = yield* removeIdleMarker.pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "Could not remove backend idle marker; keeping rollover fence held",
                {
                  cause: String(cause),
                },
              ).pipe(Effect.as(false)),
            ),
          );
          if (!removed) {
            yield* FiberHandle.run(
              rolloverHold,
              withdrawIdleMarker.pipe(Effect.andThen(gate.releaseRolloverFence())),
            );
            return;
          }
          yield* gate.releaseRolloverFence();
          return;
        }
        if (!(yield* gate.acquireRolloverFence())) {
          yield* FiberHandle.clear(rolloverHold);
          yield* removeIdleMarker.pipe(Effect.ignore);
          yield* FiberHandle.run(rolloverHold, retryAndHoldRolloverFence);
          return;
        }
        yield* publishIdleMarker;
        yield* FiberHandle.run(rolloverHold, holdRolloverFence);
      }).pipe(Effect.ignore);
    });
  },
);

export const runIdleStateSync = Effect.fn("desktopUpdate.quietRestartGate.runIdleStateSync")(
  function* <E = never>(options: {
    readonly gate: QuietRestartGate["Service"];
    readonly triggers: ReadonlyArray<Stream.Stream<void, E>>;
    readonly sendIdleTransition: (idle: boolean) => Effect.Effect<void>;
    readonly syncIdleMarker: (idle: boolean) => Effect.Effect<void>;
  }) {
    const lastSentIdleRef = yield* Ref.make<boolean | undefined>(undefined);
    yield* Stream.mergeAll(
      [...options.triggers, options.gate.pendingBackendRolloverChanges.pipe(Stream.as(undefined))],
      { concurrency: "unbounded" },
    ).pipe(
      Stream.mapEffect(() =>
        Effect.all([options.gate.isServerIdle, options.gate.pendingBackendRollover], {
          concurrency: "unbounded",
        }),
      ),
      Stream.changesWith(
        ([prevIdle, prevPending], [nextIdle, nextPending]) =>
          prevIdle === nextIdle && prevPending === nextPending,
      ),
      Stream.runForEach(([idle]) =>
        Effect.gen(function* () {
          const previousIdle = yield* Ref.getAndSet(lastSentIdleRef, idle);
          yield* Effect.all(
            [
              previousIdle === idle ? Effect.void : options.sendIdleTransition(idle),
              options.syncIdleMarker(idle),
            ],
            { concurrency: "unbounded", discard: true },
          );
        }),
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
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
    const admission = yield* Admission.QuietRestartAdmission;
    const launcherWatch = yield* LauncherWatch.LauncherWatch;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const runtimeDir = path.join(config.baseDir, "runtime");
    const markerFile = path.join(runtimeDir, DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE);
    const idleMarkerFile = path.join(runtimeDir, DESKTOP_BACKEND_IDLE_MARKER_FILE);
    const idleMarkerTempFile = `${idleMarkerFile}.tmp`;

    const publishIdleMarker = Effect.gen(function* () {
      const updatedAt = yield* Clock.currentTimeMillis;
      const payload = yield* encodeBackendIdleMarker({
        pid: process.pid,
        idle: true,
        updatedAt,
      });
      yield* fileSystem.makeDirectory(runtimeDir, { recursive: true });
      yield* fileSystem.writeFileString(idleMarkerTempFile, payload);
      yield* fileSystem.rename(idleMarkerTempFile, idleMarkerFile);
    }).pipe(
      Effect.ensuring(fileSystem.remove(idleMarkerTempFile, { force: true }).pipe(Effect.ignore)),
      Effect.ignore,
    );
    const removeIdleMarker = fileSystem.remove(idleMarkerFile, { force: true });

    yield* Effect.addFinalizer(() =>
      fileSystem.remove(idleMarkerFile, { force: true }).pipe(Effect.ignore),
    );

    const gate = yield* makeWithDeps(
      {
        hasActiveRun: Effect.all([queryHasActiveRun(sql), queryHasLiveBackgroundTask(sql)]).pipe(
          Effect.map(([activeRun, liveBackgroundTask]) => activeRun || liveBackgroundTask),
          Effect.orElseSucceed(() => true),
        ),
        remoteClientCount: sessionStore.listActive().pipe(
          Effect.map((sessions) => sessions.filter(isRemoteConnectedClientSession).length),
          Effect.orElseSucceed(() => 1),
        ),
        hasRunningTerminalSubprocess: terminalManager.listMetadata.pipe(
          Effect.map((terminals) => terminals.some((terminal) => terminal.hasRunningSubprocess)),
          Effect.orElseSucceed(() => true),
        ),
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

    const syncIdleMarker = yield* makeIdleMarkerSync({
      gate,
      publishIdleMarker,
      removeIdleMarker,
    });

    if (config.mode === "desktop" && config.desktopTelemetryControlFd !== undefined) {
      yield* receiver.quietRestartRequests.pipe(
        Stream.runForEach((request) => {
          if (request.type === "quietRestartRelease") return gate.releaseLease(request.requestId);
          if (request.type === "quietRestartDetach") {
            return launcherWatch.setDetached(request.detached).pipe(
              Effect.andThen(gate.commitBackendHandoff(request.detached)),
              Effect.andThen(
                receiver.sendQuietRestartDetachResult({
                  requestId: request.requestId,
                  detached: request.detached,
                }),
              ),
              Effect.catchCause((cause) =>
                (request.detached
                  ? launcherWatch
                      .setDetached(false)
                      .pipe(Effect.andThen(gate.commitBackendHandoff(false)))
                  : Effect.void
                ).pipe(
                  Effect.andThen(
                    Effect.logWarning("Failed to handle quiet restart detach request", {
                      cause: String(cause),
                    }),
                  ),
                ),
              ),
            );
          }
          return gate.probe(request).pipe(
            Effect.flatMap((result) => receiver.sendQuietRestartProbeResult(result)),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to handle quiet restart probe", { cause: String(cause) }),
            ),
          );
        }),
        Effect.forkScoped,
      );

      // Push idle transitions whenever runs, background task rosters, connected sessions or terminal subprocesses change so desktop avoids polling.
      const runChanges = Stream.unwrap(
        events.latestApplicationSequence.pipe(
          Effect.map((afterSequence) =>
            events.streamApplicationEvents({ afterSequence }).pipe(
              Stream.filter(
                (stored) =>
                  "event" in stored &&
                  (stored.event.type === "run.created" ||
                    stored.event.type === "run.updated" ||
                    stored.event.type === "provider-thread.updated"),
              ),
              Stream.as(undefined),
            ),
          ),
          Effect.orElseSucceed(() => Stream.empty),
        ),
      );
      const sessionChanges = sessionStore.streamChanges.pipe(Stream.as(undefined));
      // Terminal activity and exit events carry subprocess state changes that runs and sessions miss.
      const terminalChanges = Stream.callback<void>((queue) =>
        Effect.acquireRelease(
          terminalManager.subscribeMetadata(() =>
            Queue.offer(queue, undefined).pipe(Effect.asVoid),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        ),
      );

      yield* runIdleStateSync({
        gate,
        triggers: [runChanges, sessionChanges, terminalChanges],
        sendIdleTransition: (idle) =>
          receiver.sendQuietRestartIdleTransition(idle).pipe(Effect.ignore),
        syncIdleMarker,
      }).pipe(Effect.forkScoped);
    }

    return gate;
  }),
);
