// oxlint-disable t3code/no-mock-soup-in-tests -- ThreadManagementService is the whole orchestration store; this service only reads runs and cards from it and dispatches one command.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ThreadId, type VoiceEvent } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ensureVoiceUpdatesSchema } from "../persistence/VoiceUpdatesSchema.ts";
import * as VoiceUpdates from "./VoiceUpdates.ts";

const threadId = ThreadId.make("thread-voice");
const providerInstanceId = "claude";

interface Card {
  id: string;
  threadId: string;
  runId: string;
  nodeId: string;
  type: "voice_consent_request";
  voiceStatus: string;
}

const withVoice = <A, E>(
  body: (input: {
    readonly voice: VoiceUpdates.VoiceUpdates["Service"];
    readonly cards: Map<string, Card>;
    /** The thread's one run; a test ends it by changing its status. */
    readonly run: { status: string };
    /** Each consent card as it is first shown, so a test answers it once it exists. */
    readonly shown: Queue.Queue<Card>;
    readonly device: (
      connectionId: string,
      label: string,
    ) => Effect.Effect<
      {
        readonly next: Effect.Effect<VoiceEvent>;
        readonly received: Array<VoiceEvent>;
      },
      never,
      Scope.Scope
    >;
  }) => Effect.Effect<A, E, Scope.Scope>,
  options: { readonly delegated?: boolean; readonly runStatus?: string } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cards = new Map<string, Card>();
      const run = { status: options.runStatus ?? "running" };
      const shown = yield* Queue.unbounded<Card>();
      const layerDependencies = Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                lineage: { relationshipToParent: options.delegated ? "subagent" : null },
                delegatedFrom: null,
              },
              runs: [
                {
                  id: "run-1",
                  ordinal: 1,
                  status: run.status,
                  rootNodeId: "node-root",
                  providerInstanceId,
                },
              ],
              turnItems: [...cards.values()],
            } as never),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "voice_consent_request.record") {
                const existing = cards.get(command.turnItemId);
                // A decided card stays decided, as the orchestrator keeps it.
                if (existing === undefined || existing.voiceStatus === "pending") {
                  const card: Card = {
                    id: command.turnItemId,
                    threadId: command.threadId,
                    runId: command.runId,
                    nodeId: command.nodeId,
                    type: "voice_consent_request",
                    voiceStatus: command.voiceStatus,
                  };
                  cards.set(command.turnItemId, card);
                  if (existing === undefined) yield* Queue.offer(shown, card);
                }
              }
              return {} as never;
            }),
        }),
      );
      const voice = yield* Effect.service(VoiceUpdates.VoiceUpdates).pipe(
        Effect.provide(VoiceUpdates.layer.pipe(Layer.provide(layerDependencies))),
      );
      // A device that reported itself and listens: `next` waits for the next line sent to it.
      const device = (connectionId: string, label: string) =>
        Effect.gen(function* () {
          yield* voice.reportActive(connectionId, { deviceLabel: label, clientKind: "web" });
          const pull = yield* Stream.toPull(voice.subscribe(connectionId));
          const received: Array<VoiceEvent> = [];
          const lines = yield* Queue.unbounded<VoiceEvent>();
          // Reading starts the subscription, so this runs from the start, as a client's would.
          yield* Effect.forkScoped(
            Effect.forever(
              pull.pipe(
                Effect.flatMap((chunk) => {
                  received.push(...chunk);
                  return Queue.offerAll(
                    lines,
                    chunk.filter((event) => event.type === "speak"),
                  );
                }),
              ),
            ).pipe(Effect.ignore),
          );
          const next = Queue.take(lines);
          return { next, received };
        });
      return yield* body({ voice, cards, run, shown, device });
    }).pipe(
      Effect.provide(
        Layer.effectDiscard(ensureVoiceUpdatesSchema).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );

const speak = (voice: VoiceUpdates.VoiceUpdates["Service"], message = "Come back, please.") =>
  voice.speak({ threadId, providerInstanceId: providerInstanceId as never, message });

const poll = TestClock.adjust(Duration.millis(VoiceUpdates.VOICE_CONSENT_POLL_INTERVAL_MS));

const failure = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect);

const onlySpeak = (event: VoiceEvent) =>
  event.type === "speak" ? event : assert.fail("expected a speak event");

it.effect("a delegated child is told no one is listening, and no card is shown", () =>
  withVoice(
    ({ voice, cards }) =>
      Effect.gen(function* () {
        const error = yield* failure(speak(voice));
        assert.strictEqual(error.reason, "child_thread");
        assert.include(error.message, "Tell your parent agent instead.");
        assert.strictEqual(cards.size, 0);
      }),
    { delegated: true },
  ),
);

it.effect("an off chat says so at once and asks nothing", () =>
  withVoice(({ voice, cards }) =>
    Effect.gen(function* () {
      yield* voice.setThreadState(threadId, "off");
      const error = yield* failure(speak(voice));
      assert.strictEqual(error.reason, "voice_off");
      assert.include(error.message, "The message is shown as text in the thread.");
      assert.strictEqual(cards.size, 0);
    }),
  ),
);

it.effect("a line goes to the device used last, and to no other", () =>
  withVoice(({ voice, device }) =>
    Effect.gen(function* () {
      yield* voice.setThreadState(threadId, "on");
      const laptop = yield* device("a", "Chrome (web)");
      yield* TestClock.adjust(Duration.millis(10));
      const phone = yield* device("b", "iPhone 15 (iOS app)");
      const spoken = yield* Effect.forkChild(speak(voice));
      const event = onlySpeak(yield* phone.next);
      yield* voice.ack("b", { requestId: event.requestId, result: { type: "playing" } });
      assert.deepStrictEqual(yield* Fiber.join(spoken), { spokenOn: "iPhone 15 (iOS app)" });
      assert.strictEqual(laptop.received.length, 0);
    }),
  ),
);

it.effect("an ack from another device does not count, so the line times out", () =>
  withVoice(({ voice, device }) =>
    Effect.gen(function* () {
      yield* voice.setThreadState(threadId, "on");
      yield* device("a", "Chrome (web)");
      yield* TestClock.adjust(Duration.millis(10));
      const phone = yield* device("b", "iPhone 15 (iOS app)");
      const spoken = yield* Effect.forkChild(failure(speak(voice)));
      const event = onlySpeak(yield* phone.next);
      yield* voice.ack("a", { requestId: event.requestId, result: { type: "playing" } });
      yield* TestClock.adjust(Duration.millis(VoiceUpdates.VOICE_ACK_TIMEOUT_MS));
      const error = yield* Fiber.join(spoken);
      assert.strictEqual(error.reason, "no_response");
      assert.include(error.message, "iPhone 15 (iOS app) did not respond.");
    }),
  ),
);

it.effect("a device that cannot play says why, and the agent hears it", () =>
  withVoice(({ voice, device }) =>
    Effect.gen(function* () {
      yield* voice.setThreadState(threadId, "on");
      const phone = yield* device("b", "iPhone 15 (iOS app)");
      const spoken = yield* Effect.forkChild(failure(speak(voice)));
      const event = onlySpeak(yield* phone.next);
      yield* voice.ack("b", {
        requestId: event.requestId,
        result: { type: "cannot_play", reason: "app_in_background" },
      });
      const error = yield* Fiber.join(spoken);
      assert.strictEqual(error.reason, "cannot_play");
      assert.include(error.message, "in the background");
      assert.include(error.message, "iPhone 15 (iOS app)");
    }),
  ),
);

it.effect("with no device ever active nothing is spoken", () =>
  withVoice(({ voice }) =>
    Effect.gen(function* () {
      yield* voice.setThreadState(threadId, "on");
      const error = yield* failure(speak(voice));
      assert.strictEqual(error.reason, "no_device");
    }),
  ),
);

it.effect("a most recent device that has gone is named, and no other device is tried", () =>
  withVoice(({ voice, device }) =>
    Effect.gen(function* () {
      yield* voice.setThreadState(threadId, "on");
      const laptop = yield* device("a", "Chrome (web)");
      yield* TestClock.adjust(Duration.millis(10));
      // The phone hears one line, then its connection closes.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const phone = yield* device("b", "iPhone 15 (iOS app)");
          const spoken = yield* Effect.forkChild(speak(voice));
          const event = onlySpeak(yield* phone.next);
          yield* voice.ack("b", { requestId: event.requestId, result: { type: "playing" } });
          yield* Fiber.join(spoken);
        }),
      );
      const error = yield* failure(speak(voice));
      assert.strictEqual(error.reason, "device_disconnected");
      assert.include(error.message, "iPhone 15 (iOS app)");
      assert.strictEqual(laptop.received.length, 0);
    }),
  ),
);

it.effect("the first call asks, and an allow turns the chat on and speaks", () =>
  withVoice(({ voice, cards, shown, device }) =>
    Effect.gen(function* () {
      const phone = yield* device("b", "Chrome (web)");
      const spoken = yield* Effect.forkChild(speak(voice));
      const card = yield* Queue.take(shown);
      assert.strictEqual(card.voiceStatus, "pending");
      yield* voice.answerConsent({ threadId, turnItemId: card.id as never, answer: "allow" });
      assert.strictEqual(yield* voice.getThreadState(threadId), "on");
      yield* poll;
      const event = onlySpeak(yield* phone.next);
      yield* voice.ack("b", { requestId: event.requestId, result: { type: "playing" } });
      assert.deepStrictEqual(yield* Fiber.join(spoken), { spokenOn: "Chrome (web)" });
      assert.strictEqual(cards.get(card.id)?.voiceStatus, "allowed");
    }),
  ),
);

it.effect("not now turns the chat off for later calls too, and cannot be answered again", () =>
  withVoice(({ voice, cards, shown, device }) =>
    Effect.gen(function* () {
      yield* device("b", "Chrome (web)");
      const spoken = yield* Effect.forkChild(failure(speak(voice)));
      const card = yield* Queue.take(shown);
      yield* voice.answerConsent({ threadId, turnItemId: card.id as never, answer: "decline" });
      const again = yield* Effect.flip(
        voice.answerConsent({ threadId, turnItemId: card.id as never, answer: "allow" }),
      );
      assert.strictEqual(again.reason, "already_answered");
      yield* poll;
      assert.strictEqual((yield* Fiber.join(spoken)).reason, "voice_off");
      assert.strictEqual(yield* voice.getThreadState(threadId), "off");
      assert.strictEqual((yield* failure(speak(voice))).reason, "voice_off");
      assert.strictEqual(cards.size, 1);
    }),
  ),
);

it.effect("an unanswered card times out and closes", () =>
  withVoice(({ voice, cards, shown }) =>
    Effect.gen(function* () {
      const spoken = yield* Effect.forkChild(failure(speak(voice)));
      const card = yield* Queue.take(shown);
      yield* TestClock.adjust(Duration.millis(VoiceUpdates.VOICE_CONSENT_TIMEOUT_MS));
      const error = yield* Fiber.join(spoken);
      assert.strictEqual(error.reason, "no_answer");
      assert.strictEqual(cards.get(card.id)?.voiceStatus, "timed_out");
      assert.strictEqual(yield* voice.getThreadState(threadId), "unset");
    }),
  ),
);

it.effect("turning voice on while the card waits answers it, and the line is spoken", () =>
  withVoice(({ voice, cards, shown, device }) =>
    Effect.gen(function* () {
      const phone = yield* device("b", "Chrome (web)");
      const spoken = yield* Effect.forkChild(speak(voice));
      const card = yield* Queue.take(shown);
      yield* voice.setThreadState(threadId, "on");
      yield* poll;
      const event = onlySpeak(yield* phone.next);
      yield* voice.ack("b", { requestId: event.requestId, result: { type: "playing" } });
      assert.deepStrictEqual(yield* Fiber.join(spoken), { spokenOn: "Chrome (web)" });
      assert.strictEqual(cards.get(card.id)?.voiceStatus, "allowed");
    }),
  ),
);

it.effect("a card whose call ends without an answer closes as cancelled", () =>
  withVoice(({ voice, cards, run, shown }) =>
    Effect.gen(function* () {
      // The tool call is cancelled (MCP cancel or Stop).
      const cancelled = yield* Effect.forkChild(speak(voice));
      const first = yield* Queue.take(shown);
      yield* Fiber.interrupt(cancelled);
      assert.strictEqual(cards.get(first.id)?.voiceStatus, "cancelled");
      // The run ends while the card waits.
      const spoken = yield* Effect.forkChild(failure(speak(voice)));
      const second = yield* Queue.take(shown);
      run.status = "completed";
      yield* poll;
      assert.strictEqual((yield* Fiber.join(spoken)).reason, "no_answer");
      assert.strictEqual(cards.get(second.id)?.voiceStatus, "cancelled");
      assert.strictEqual(yield* voice.getThreadState(threadId), "unset");
    }),
  ),
);

it.effect("a run that is not active cannot speak", () =>
  withVoice(
    ({ voice }) =>
      Effect.gen(function* () {
        const error = yield* failure(speak(voice));
        assert.strictEqual(error.reason, "not_active");
      }),
    { runStatus: "completed" },
  ),
);
