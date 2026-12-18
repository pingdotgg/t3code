// Lets an agent say one short line out loud on the device the human used last. The chat's consent
// is stored here and enforced here; clients only show the card and play what they are sent.
// Presence is per connection and lives in memory: a restart forgets it, and clients report again on
// their next interaction.
import {
  CommandId,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type ThreadId,
  TurnItemId,
  type VoiceAckInput,
  type VoiceAnswerConsentInput,
  type VoiceEvent,
  type VoiceReportActiveInput,
  type VoiceThreadState,
  VoiceUpdatesError,
  isDelegatedAppThread,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import {
  type SpeakFailure,
  VOICE_TEXT_NOTE,
  speakFailureText,
} from "@t3tools/shared/voiceUpdatesText";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

export const VOICE_CONSENT_TIMEOUT_MS = 10 * 60 * 1_000;
export const VOICE_ACK_TIMEOUT_MS = 5_000;
export const VOICE_CONSENT_POLL_INTERVAL_MS = 500;

const VOICE_SPEAK_FAILURE_REASONS = [
  "not_active",
  "child_thread",
  "voice_off",
  "no_answer",
  "no_device",
  "device_disconnected",
  "cannot_play",
  "no_response",
  "storage",
] as const;

/** Why nothing was spoken. `message` is written for the agent and ends with where the text went. */
export class VoiceSpeakError extends Schema.TaggedError<VoiceSpeakError>()("VoiceSpeakError", {
  reason: Schema.Literals(VOICE_SPEAK_FAILURE_REASONS),
  message: Schema.String,
}) {}

// Clients parse these texts back to show their own copy, so they come from the shared module.
const notSpoken = (failure: SpeakFailure) =>
  new VoiceSpeakError({ reason: failure.kind, message: speakFailureText(failure) });

const notReached = (reason: "not_active" | "storage", message: string) =>
  new VoiceSpeakError({ reason, message: `${message} ${VOICE_TEXT_NOTE}` });

const voiceOff = () => notSpoken({ kind: "voice_off" });

export interface SpeakInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly message: string;
}

export interface SpeakResult {
  readonly spokenOn: string;
}

interface Connection {
  deviceLabel: string | null;
  lastActiveAt: number;
  /** Null once the connection has closed: its entry stays only while it is the most recent. */
  queue: Queue.Queue<VoiceEvent> | null;
}

type CardAnswer = "allowed" | "declined" | "cancelled" | "timed_out";

export class VoiceUpdates extends Context.Service<
  VoiceUpdates,
  {
    readonly getThreadState: (
      threadId: ThreadId,
    ) => Effect.Effect<VoiceThreadState, VoiceUpdatesError>;
    readonly setThreadState: (
      threadId: ThreadId,
      state: "on" | "off",
    ) => Effect.Effect<void, VoiceUpdatesError>;
    readonly answerConsent: (
      input: VoiceAnswerConsentInput,
    ) => Effect.Effect<void, VoiceUpdatesError>;
    readonly reportActive: (
      connectionId: string,
      input: VoiceReportActiveInput,
    ) => Effect.Effect<void>;
    /** Events for one connection until the stream ends; speak requests reach no other. */
    readonly subscribe: (connectionId: string) => Stream.Stream<VoiceEvent>;
    readonly ack: (connectionId: string, input: VoiceAckInput) => Effect.Effect<void>;
    readonly speak: (input: SpeakInput) => Effect.Effect<SpokenResult, VoiceSpeakError>;
  }
>()("t3/voiceUpdates/VoiceUpdates") {}

export type SpokenResult = SpeakResult;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  // Reading a card's answer and writing it run one at a time, so a card and the chat's state agree.
  const answering = yield* Semaphore.make(1);

  const connections = new Map<string, Connection>();
  const waitingForAck = new Map<
    string,
    { readonly connectionId: string; readonly ack: Deferred.Deferred<VoiceAckInput["result"]> }
  >();

  const mostRecent = () => {
    let best: [string, Connection] | undefined;
    for (const entry of connections) {
      if (entry[1].deviceLabel === null) continue;
      if (best === undefined || entry[1].lastActiveAt >= best[1].lastActiveAt) best = entry;
    }
    return best;
  };

  // A closed connection stays only while it is the most recent device, so the error can name it.
  const pruneClosed = () => {
    const keep = mostRecent()?.[0];
    for (const [id, connection] of connections) {
      if (connection.queue === null && id !== keep) connections.delete(id);
    }
  };

  const broadcast = (event: VoiceEvent) =>
    Effect.forEach(
      [...connections.values()].flatMap((connection) =>
        connection.queue === null ? [] : [connection.queue],
      ),
      (queue) => Queue.offer(queue, event),
      { discard: true },
    );

  const getThreadState = Effect.fn("VoiceUpdates.getThreadState")(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly state: string }>`
      SELECT state FROM thread_voice_updates WHERE thread_id = ${threadId}`.pipe(
      Effect.mapError((cause) => new VoiceUpdatesError({ reason: "load_failed", cause })),
    );
    const state = rows[0]?.state;
    return state === "on" || state === "off" ? state : ("unset" as const);
  });

  const setThreadState = Effect.fn("VoiceUpdates.setThreadState")(function* (
    threadId: ThreadId,
    state: "on" | "off",
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO thread_voice_updates (thread_id, state, updated_at)
      VALUES (${threadId}, ${state}, ${now})
      ON CONFLICT (thread_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`.pipe(
      Effect.mapError((cause) => new VoiceUpdatesError({ reason: "store_failed", cause })),
    );
    yield* broadcast({ type: "threadStateChanged", threadId, state });
  });

  const loadCards = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["voice_consent_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new VoiceUpdatesError({ reason: "load_failed", cause })));

  const record = (
    input: {
      readonly threadId: ThreadId;
      readonly runId: NonNullable<OrchestrationV2TurnItem["runId"]>;
      readonly nodeId: NonNullable<OrchestrationV2TurnItem["nodeId"]>;
      readonly turnItemId: TurnItemId;
    },
    voiceStatus: "pending" | CardAnswer,
  ) =>
    threads.dispatch({
      type: "voice_consent_request.record",
      commandId: CommandId.make(`voice-consent:${input.turnItemId}:${voiceStatus}`),
      ...input,
      voiceStatus,
    });

  const answerConsent = Effect.fn("VoiceUpdates.answerConsent")(function* (
    input: VoiceAnswerConsentInput,
  ) {
    const { turnItems } = yield* loadCards(input.threadId);
    const item = turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "voice_consent_request") {
      return yield* new VoiceUpdatesError({ reason: "not_found" });
    }
    if (item.voiceStatus !== "pending") {
      return yield* new VoiceUpdatesError({ reason: "already_answered" });
    }
    if (item.runId === null || item.nodeId === null) {
      return yield* new VoiceUpdatesError({ reason: "not_found" });
    }
    const allow = input.answer === "allow";
    // The state first: a tool that sees the closed card must also see the state it set.
    yield* setThreadState(input.threadId, allow ? "on" : "off");
    yield* record(
      {
        threadId: input.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        turnItemId: item.id,
      },
      allow ? "allowed" : "declined",
    ).pipe(Effect.mapError((cause) => new VoiceUpdatesError({ reason: "store_failed", cause })));
  }, answering.withPermits(1));

  const reportActive = Effect.fn("VoiceUpdates.reportActive")(function* (
    connectionId: string,
    input: VoiceReportActiveInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const connection = connections.get(connectionId);
    if (connection === undefined) {
      connections.set(connectionId, {
        deviceLabel: input.deviceLabel,
        lastActiveAt: now,
        queue: null,
      });
    } else {
      connection.deviceLabel = input.deviceLabel;
      connection.lastActiveAt = now;
    }
    pruneClosed();
  });

  const subscribe = (connectionId: string): Stream.Stream<VoiceEvent> =>
    Stream.unwrap(
      Effect.acquireRelease(
        Queue.unbounded<VoiceEvent>().pipe(
          Effect.tap((queue) =>
            Effect.sync(() => {
              const connection = connections.get(connectionId);
              if (connection === undefined) {
                connections.set(connectionId, { deviceLabel: null, lastActiveAt: 0, queue });
              } else {
                connection.queue = queue;
              }
            }),
          ),
        ),
        (queue) =>
          Effect.sync(() => {
            const connection = connections.get(connectionId);
            if (connection?.queue === queue) {
              connection.queue = null;
              if (connection.deviceLabel === null) connections.delete(connectionId);
              pruneClosed();
            }
          }).pipe(Effect.andThen(Queue.shutdown(queue))),
      ).pipe(Effect.map((queue) => Stream.fromQueue(queue))),
    );

  const ack = Effect.fn("VoiceUpdates.ack")(function* (connectionId: string, input: VoiceAckInput) {
    const waiting = waitingForAck.get(input.requestId);
    // Only the device the line went to can answer for it; a late or repeated ack finds nothing.
    if (waiting === undefined || waiting.connectionId !== connectionId) return;
    waitingForAck.delete(input.requestId);
    yield* Deferred.succeed(waiting.ack, input.result);
  });

  /** Waits for the user's answer to a consent card, closing the card whenever the call ends first. */
  const askConsent = Effect.fn("VoiceUpdates.askConsent")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: NonNullable<OrchestrationV2TurnItem["runId"]>;
    readonly nodeId: NonNullable<OrchestrationV2TurnItem["nodeId"]>;
  }) {
    const turnItemId = TurnItemId.make(`turn-item:voice-consent:${yield* random.uuidV4()}`);
    const card = { ...input, turnItemId };
    const storage = () => notReached("storage", "Could not ask for voice consent.");
    // A decided card stays decided in the orchestrator, so closing one the user answered is a no-op.
    const close = (status: CardAnswer) =>
      record(card, status).pipe(
        Effect.as(status),
        Effect.catch((error) =>
          Effect.logWarning("Could not close a voice consent card", { error: String(error) }).pipe(
            Effect.as(status),
          ),
        ),
      );
    // Run while holding `answering`, so an answer is either fully in or not yet started.
    const check = Effect.gen(function* () {
      const projection = yield* threads
        .getThreadRecords(input.threadId, ["runs", "turnItems"], {
          runIds: [input.runId],
          turnItemRunId: input.runId,
          turnItemTypes: ["voice_consent_request"],
          messageRoles: [],
        })
        .pipe(Effect.mapError(storage));
      const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
      if (item?.type === "voice_consent_request" && item.voiceStatus !== "pending") {
        return item.voiceStatus;
      }
      // The chat's toggle, or another card, answered for the whole chat.
      const state = yield* getThreadState(input.threadId).pipe(Effect.mapError(storage));
      if (state !== "unset") return yield* close(state === "on" ? "allowed" : "declined");
      const run = projection.runs.find((candidate) => candidate.id === input.runId);
      // The run ended, or a steer replaced its root: nobody can answer into this call.
      if (
        run === undefined ||
        ThreadManagementService.isTerminalRunStatus(run.status) ||
        run.rootNodeId !== input.nodeId
      ) {
        return yield* close("cancelled");
      }
      return undefined;
    });
    return yield* Effect.acquireUseRelease(
      record(card, "pending").pipe(Effect.mapError(storage)),
      () =>
        Effect.gen(function* () {
          const answered = yield* Effect.gen(function* () {
            while (true) {
              const answer = yield* check.pipe(answering.withPermits(1));
              if (answer !== undefined) return answer;
              yield* Effect.sleep(Duration.millis(VOICE_CONSENT_POLL_INTERVAL_MS));
            }
          }).pipe(Effect.timeoutOption(Duration.millis(VOICE_CONSENT_TIMEOUT_MS)));
          if (Option.isSome(answered)) return answered.value;
          // An answer can land right at the deadline.
          return yield* Effect.gen(function* () {
            return (yield* check) ?? (yield* close("timed_out"));
          }).pipe(answering.withPermits(1));
        }),
      // Interrupted (a cancelled tool call) or failed: the call is gone, so the card is too.
      (_, exit) =>
        Exit.isSuccess(exit) ? Effect.void : close("cancelled").pipe(answering.withPermits(1)),
    );
  });

  const speak = Effect.fn("VoiceUpdates.speak")(function* (input: SpeakInput) {
    const projection = yield* threads
      .getThreadRecords(input.threadId, ["runs"], {
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
      })
      .pipe(Effect.mapError(() => notReached("storage", "Could not read this thread.")));
    const run = ThreadManagementService.latestActiveRun(projection);
    if (
      run === undefined ||
      run.rootNodeId === null ||
      run.providerInstanceId !== input.providerInstanceId
    ) {
      return yield* notReached(
        "not_active",
        "Speaking requires an active run owned by this MCP provider session.",
      );
    }
    if (isDelegatedAppThread(projection.thread)) {
      return yield* notSpoken({ kind: "child_thread" });
    }
    const readState = getThreadState(input.threadId).pipe(
      Effect.mapError(() => notReached("storage", "Could not read this chat's voice setting.")),
    );
    let state = yield* readState;
    if (state === "off") return yield* voiceOff();
    if (state === "unset") {
      const answer = yield* askConsent({
        threadId: input.threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
      });
      if (answer === "declined") return yield* voiceOff();
      if (answer !== "allowed") return yield* notSpoken({ kind: "no_answer" });
      state = yield* readState;
      // Turned off again between the answer and now.
      if (state !== "on") return yield* voiceOff();
    }

    const target = mostRecent();
    if (target === undefined) return yield* notSpoken({ kind: "no_device" });
    const [connectionId, connection] = target;
    const device = connection.deviceLabel ?? "";
    const queue = connection.queue;
    if (queue === null) return yield* notSpoken({ kind: "device_disconnected", device });
    const requestId = yield* random.uuidV4();
    const result = yield* Effect.acquireUseRelease(
      Deferred.make<VoiceAckInput["result"]>().pipe(
        Effect.tap((ack) => Effect.sync(() => waitingForAck.set(requestId, { connectionId, ack }))),
      ),
      (ack) =>
        Queue.offer(queue, {
          type: "speak",
          requestId,
          threadId: input.threadId,
          message: input.message,
        }).pipe(
          Effect.andThen(Deferred.await(ack)),
          Effect.timeoutOption(Duration.millis(VOICE_ACK_TIMEOUT_MS)),
        ),
      () => Effect.sync(() => waitingForAck.delete(requestId)),
    );
    if (Option.isNone(result)) return yield* notSpoken({ kind: "no_response", device });
    if (result.value.type === "cannot_play") {
      return yield* notSpoken({ kind: "cannot_play", reason: result.value.reason, device });
    }
    return { spokenOn: device };
  });

  return VoiceUpdates.of({
    getThreadState,
    setThreadState,
    answerConsent,
    reportActive,
    subscribe,
    ack,
    speak,
  });
});

export const layer = Layer.effect(VoiceUpdates, make);
