import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSelfUpdateError, type ServerScheduledUpdate } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RestartGate from "../restartGate.ts";
import * as ScheduledUpdate from "./scheduledUpdate.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";

const AT = "2026-12-01T00:00:00.000Z";
const request = { targetVersion: "1.1.0" };

const makeHarness = Effect.fn("test.makeScheduledUpdateHarness")(function* (
  options: {
    readonly mode?: "web" | "desktop";
    readonly commit?: Effect.Effect<never, ServerSelfUpdateError>;
    /** Runs between the last check and the launcher's answer. */
    readonly handOff?: Effect.Effect<void>;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const mode = options.mode ?? "web";
  const handoffs = yield* Queue.unbounded<"handoff">();
  // Runs between the download and the restart, where a person can still send a message.
  let duringPrepare: Effect.Effect<void, ServerSelfUpdateError> = Effect.void;
  const gate = RestartGate.make();
  const launcherGone = yield* Deferred.make<void>();
  /** What a client's own commit ends with; it returns only on failure. */
  const clientCommit = yield* Deferred.make<never, ServerSelfUpdateError>();
  const released: string[] = [];
  let tokens = 0;

  let events = 0;
  /** Stores a run as the projection would, then publishes the event that announces it. */
  const setRun = Effect.fnUntraced(function* (thread: string, status: "running" | "completed") {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(thread);
    const runId = RunId.make(`run-${thread}`);
    yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${thread}, 'project-1', ${thread}, 'codex', 'full-access', 'default', ${AT}, ${AT}, '{}')`;
    yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES (${runId}, ${thread}, 1, 'codex', ${status}, ${AT}, '{}')`;
    const stored = yield* store.appendAgentEvents({
      events: [
        {
          id: EventId.make(`event-${++events}`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("message-1"),
            rootNodeId: NodeId.make("node-1"),
            activeAttemptId: RunAttemptId.make("attempt-1"),
            status,
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    yield* store.publishCommitted(stored);
  }, Effect.orDie);

  const service = yield* ScheduledUpdate.make().pipe(
    Effect.provideService(
      ServerSelfUpdate.ServerSelfUpdate,
      ServerSelfUpdate.ServerSelfUpdate.of({
        update: (
          input,
          reportProgress = () => Effect.void,
          onHandoffAccepted = () => Effect.void,
        ) =>
          Effect.gen(function* () {
            yield* reportProgress("downloading");
            yield* duringPrepare;
            yield* reportProgress("installing");
            if (mode === "desktop") {
              const desktopUpdateToken = `token-${++tokens}`;
              return { ...input, method: "desktop-app" as const, desktopUpdateToken };
            }
            yield* options.handOff ?? Effect.void;
            yield* onHandoffAccepted();
            yield* Queue.offer(handoffs, "handoff");
            return { ...input, method: "boot-service" as const, updateId: "update-1" };
          }),
        commitDesktopUpdate: () => Deferred.await(clientCommit),
      }),
    ),
    Effect.provideService(RestartGate.RestartGate, gate),
    Effect.provideService(
      ServiceLauncherClient.ServiceLauncherClient,
      ServiceLauncherClient.ServiceLauncherClient.of({
        managed: true,
        protocol: 4,
        requestUpdate: () => Effect.die("unexpected launcher request"),
        prepareTrial: () => Effect.undefined,
        disconnected: Deferred.await(launcherGone),
      }),
    ),
    Effect.provideService(
      DesktopAppUpdate.DesktopAppUpdate,
      DesktopAppUpdate.DesktopAppUpdate.of({
        available: mode === "desktop",
        run: () => Effect.die("unexpected desktop update run"),
        release: (token) => Effect.sync(() => void released.push(token)),
        commit: () =>
          Queue.offer(handoffs, "handoff").pipe(Effect.andThen(options.commit ?? Effect.never)),
      }),
    ),
    Effect.provideService(ServerConfig.ServerConfig, {
      ...(yield* ServerConfig.ServerConfig),
      mode,
    }),
  );
  const states = yield* Queue.unbounded<ServerScheduledUpdate | null>();
  yield* service.scheduled.pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  expect(yield* Queue.take(states)).toBeNull();
  return {
    service,
    states,
    handoffs,
    setRun,
    released,
    launcherGone,
    clientCommit,
    sendMessage: gate.admit(Effect.void),
    /** Takes a slot as a scheduled task's check script does, and returns how to give it back. */
    occupyGate: Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      yield* gate.admit(Deferred.await(done)).pipe(Effect.forkScoped({ startImmediately: true }));
      return Deferred.succeed(done, undefined);
    }),
    onPrepare: (effect: typeof duringPrepare) => {
      duringPrepare = effect;
    },
  };
});

const layer = Layer.mergeAll(
  OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-scheduled-update-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);
const whenIdle = { ...request, waitForWork: true };

it.effect("restarts by itself once the running turn ends, and starts no turn meanwhile", () =>
  Effect.gen(function* () {
    const { service, states, handoffs, setRun, sendMessage, launcherGone } = yield* makeHarness();
    yield* setRun("thread-1", "running");
    expect((yield* service.update(whenIdle)).scheduled).toBe(true);
    expect(yield* Queue.take(states)).toEqual({ request, ...request, threads: 1, needsInput: 0 });
    yield* sendMessage;

    yield* setRun("thread-1", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    expect(yield* Queue.size(handoffs)).toBe(0);
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(handoffs);
    // This server is about to stop, so the client keeps the message for the updated one.
    const held = yield* sendMessage.pipe(Effect.forkScoped);
    yield* TestClock.adjust("1 minute");
    expect(held.pollUnsafe()).toBeUndefined();
    // Too late to call off or ask again: the restart is under way, and keeps saying so.
    const tooLate = "This server is already restarting to update.";
    expect((yield* service.cancel.pipe(Effect.flip)).message).toBe(tooLate);
    expect((yield* service.update(request).pipe(Effect.flip)).reason).toBe(tooLate);
    expect(held.pollUnsafe()).toBeUndefined();
    expect(yield* Queue.size(handoffs)).toBe(0);
    // The launcher may copy a large database first. Only its death gives the server back.
    yield* TestClock.adjust("1 hour");
    expect(held.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(launcherGone, undefined);
    yield* Fiber.join(held);
    expect(yield* Queue.take(states)).toHaveProperty("failure");
  }).pipe(Effect.provide(layer)),
);

it.effect("a client that disconnects while the server restarts does not leave it closed", () =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<void>();
    const { service, states, handoffs, sendMessage, launcherGone } = yield* makeHarness({
      handOff: Deferred.await(answer),
    });
    const client = yield* service
      .update(whenIdle)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* Fiber.interrupt(client);
    yield* Deferred.succeed(answer, undefined);
    yield* Queue.take(handoffs);
    yield* Deferred.succeed(launcherGone, undefined);
    expect(yield* Queue.take(states)).toHaveProperty("failure");
    yield* sendMessage;
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps waiting when a turn starts right before the restart", () =>
  Effect.gen(function* () {
    const { service, states, handoffs, setRun, sendMessage, onPrepare } = yield* makeHarness();
    yield* setRun("thread-1", "running");
    yield* service.update(whenIdle);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    onPrepare(setRun("thread-2", "running"));
    yield* setRun("thread-1", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    yield* TestClock.adjust("5 seconds");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    expect(yield* Queue.size(handoffs)).toBe(0);
    yield* sendMessage;

    onPrepare(Effect.void);
    yield* setRun("thread-2", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(handoffs);
  }).pipe(Effect.provide(layer)),
);

it.effect("a busy gate keeps an idle update waiting, where Cancel still works", () =>
  Effect.gen(function* () {
    const { service, states, handoffs, setRun, occupyGate } = yield* makeHarness();
    const release = yield* occupyGate;
    const ask = Effect.gen(function* () {
      const asked = yield* service.update(whenIdle).pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(asked)).scheduled).toBe(true);
      expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(handoffs)).toBe(0);
    });
    yield* ask;
    yield* service.cancel;
    expect(yield* Queue.take(states)).toBeNull();

    yield* ask;
    yield* setRun("thread-1", "running");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    yield* setRun("thread-1", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    yield* release;
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(handoffs);
  }).pipe(Effect.provide(layer)),
);

it.effect("cancel drops the waiting update, and updating without waiting restarts now", () =>
  Effect.gen(function* () {
    const { service, states, handoffs, setRun, onPrepare, occupyGate } = yield* makeHarness();
    yield* setRun("thread-1", "running");
    yield* service.update(whenIdle);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    yield* service.cancel;
    expect(yield* Queue.take(states)).toBeNull();
    yield* setRun("thread-1", "completed");
    yield* TestClock.adjust("1 minute");
    expect(yield* Queue.size(handoffs)).toBe(0);

    yield* setRun("thread-1", "running");
    yield* service.update(whenIdle);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    // A request that fails leaves the update that waits.
    onPrepare(Effect.fail(new ServerSelfUpdateError({ reason: "No network." })));
    yield* service.update({ targetVersion: "1.2.0" }).pipe(Effect.flip);
    expect(yield* Queue.take(states)).toBeNull();
    expect(yield* Queue.take(states)).toMatchObject({ ...request, threads: 1 });

    onPrepare(Effect.void);
    yield* Effect.asVoid(occupyGate);
    expect((yield* service.update(request)).updateId).toBe("update-1");
    expect(yield* Queue.take(states)).toBeNull();
    yield* Queue.take(handoffs);
    yield* service.cancel.pipe(Effect.flip);
  }).pipe(Effect.provide(layer)),
);

it.effect("restarts the desktop app on the server's word, never the client's", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      mode: "desktop",
      commit: Effect.fail(new ServerSelfUpdateError({ reason: "The installer failed." })),
    });
    const { service, states, handoffs, setRun, sendMessage, released, clientCommit } = harness;
    // Nothing runs yet. A client given the token could commit after a new turn had started.
    const asked = yield* service.update(whenIdle);
    expect(asked).toEqual({ ...request, method: "desktop-app", scheduled: true });
    // The desktop app reserves a prepared update; one that waits must not block another version.
    expect(released).toEqual(["token-1"]);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    yield* setRun("thread-1", "running");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    yield* TestClock.adjust("1 minute");
    expect(yield* Queue.size(handoffs)).toBe(0);
    // Its client commits "restart now", and may disconnect first. The update waits until then.
    const restartNow = Effect.gen(function* () {
      const { desktopUpdateToken = "" } = yield* service.update(request);
      expect(yield* Queue.take(states)).toBeNull();
      expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
      return desktopUpdateToken;
    });
    const cancelled = yield* restartNow;
    yield* service.cancel;
    expect(released).toEqual(["token-1", cancelled]);
    expect(yield* Queue.take(states)).toBeNull();
    yield* service.update(whenIdle);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    // The client whose restart was cancelled commits late, and does not disturb the newer one.
    const token = yield* restartNow;
    const commit = (value: string) => service.commitDesktopUpdate(value).pipe(Effect.flip);
    expect((yield* commit(cancelled)).reason).toBe("This desktop update is no longer prepared.");
    expect(released).not.toContain(token);
    // From its commit on it is too late to cancel, and a client that reconnects commits it again.
    const commits = yield* Effect.all([commit(token), commit(token)], {
      concurrency: "unbounded",
    }).pipe(Effect.forkScoped({ startImmediately: true }));
    expect(yield* Queue.take(states)).toBeNull();
    yield* service.cancel.pipe(Effect.flip);
    // If the restart fails, the update waits again.
    yield* Deferred.fail(clientCommit, new ServerSelfUpdateError({ reason: "Not installed." }));
    expect((yield* Fiber.join(commits)).map(({ reason }) => reason)).toEqual([
      "Not installed.",
      "Not installed.",
    ]);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });

    yield* setRun("thread-1", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(handoffs);
    expect(yield* Queue.take(states)).toMatchObject({ failure: "The installer failed." });
    yield* sendMessage;
  }).pipe(Effect.provide(layer)),
);
