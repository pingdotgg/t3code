import { assert, it } from "@effect/vitest";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import type { Answer, Situation } from "./TandemDecisionSource.ts";
import * as TandemFallbackSource from "./TandemFallbackSource.ts";

const situation: Effect.Effect<Situation> = Effect.succeed({
  heard: { rev: 1, settled: 0, tentative: true, audioMs: 0 },
  packet: {
    board: {
      revision: 0,
      path: "fallback",
      listening: "listening",
      bubbles: [],
      queue: [],
      driving: null,
    },
    settled: "",
    tentative: "open it",
    screen: undefined,
    changed: [],
  },
});

/** The source with a chat whose every question the test answers. */
const openSource = Effect.gen(function* () {
  const chats = yield* Queue.unbounded<void>();
  const questions = yield* Queue.unbounded<{
    readonly answer: Deferred.Deferred<string, TextGenerationError>;
    readonly cutOff: Deferred.Deferred<void>;
  }>();
  const decisions = yield* Queue.unbounded<Answer>();
  const source = yield* TandemFallbackSource.make(
    () =>
      Queue.offer(chats, undefined).pipe(
        Effect.as({
          ask: Effect.fnUntraced(function* () {
            const answer = yield* Deferred.make<string, TextGenerationError>();
            const cutOff = yield* Deferred.make<void>();
            yield* Queue.offer(questions, { answer, cutOff });
            return yield* Deferred.await(answer).pipe(
              Effect.onInterrupt(() => Deferred.succeed(cutOff, undefined)),
            );
          }),
        }),
      ),
    Effect.succeed(true),
    Effect.succeed("The rules."),
  ).open(
    () => situation,
    (answer) => Queue.offer(decisions, answer).pipe(Effect.asVoid),
  );
  return { source, chats, questions, decisions };
});

it.effect("cuts off an answer when a correction arrives, and decides on the next one", () =>
  Effect.gen(function* () {
    const { source, questions, decisions } = yield* openSource;
    yield* source.changed(false);
    const first = yield* Queue.take(questions);
    yield* source.changed(true);
    yield* Deferred.await(first.cutOff);
    yield* TestClock.adjust("1 second");
    const second = yield* Queue.take(questions);
    yield* Deferred.succeed(second.answer, 'Sure: {"actions":[{"kind":"ignore"}]}');
    assert.deepStrictEqual(yield* Queue.take(decisions), { actions: [{ kind: "ignore" }] });
  }).pipe(Effect.scoped),
);

it.effect("asks nothing more about words that Stop came after", () =>
  Effect.gen(function* () {
    const { source, questions } = yield* openSource;
    yield* source.changed(false);
    const first = yield* Queue.take(questions);
    yield* source.changed(false);
    yield* source.stop;
    yield* Deferred.await(first.cutOff);
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual(yield* Queue.size(questions), 0);
    yield* source.changed(false);
    yield* Queue.take(questions);
  }).pipe(Effect.scoped),
);

it.effect("says so when an answer can't be read", () =>
  Effect.gen(function* () {
    const { source, questions } = yield* openSource;
    const said = yield* source.events.pipe(
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* source.changed(false);
    yield* Deferred.succeed((yield* Queue.take(questions)).answer, "Sure, opening it.");
    assert.deepStrictEqual(
      (yield* Fiber.join(said)).map(({ kind }) => kind),
      ["asked", "undecided"],
    );
  }).pipe(Effect.scoped),
);

it.effect("has recovered once there is a model, if a missing one made it fail", () =>
  Effect.gen(function* () {
    const model = yield* Ref.make(false);
    const failures = yield* Queue.unbounded<void>();
    const source = yield* TandemFallbackSource.make(
      () =>
        Effect.gen(function* () {
          if (!(yield* Ref.get(model))) {
            return yield* new TandemFallbackSource.NoFallbackModelError();
          }
          return yield* new TextGenerationError({ operation: "unsavedChat", detail: "Limit." });
        }),
      Ref.get(model),
      Effect.succeed("The rules."),
    ).open(
      () => situation,
      () => Effect.void,
    );
    yield* source.events.pipe(
      Stream.runForEach(({ kind }) =>
        kind === "failed" ? Queue.offer(failures, undefined) : Effect.void,
      ),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* source.changed(false);
    yield* Queue.take(failures);
    assert.isFalse(yield* source.recovered);
    yield* Ref.set(model, true);
    assert.isTrue(yield* source.recovered);
    // A model that is there and can't answer would fail the next request too.
    yield* source.changed(false);
    yield* Queue.take(failures);
    assert.isFalse(yield* source.recovered);
  }).pipe(Effect.scoped),
);

it.effect("starts a new chat when one that worked stops", () =>
  Effect.gen(function* () {
    const { source, chats, questions, decisions } = yield* openSource;
    yield* source.changed(false);
    yield* Deferred.succeed((yield* Queue.take(questions)).answer, '{"actions":[]}');
    yield* Queue.take(decisions);
    yield* source.changed(false);
    yield* TestClock.adjust("1 second");
    yield* Deferred.fail(
      (yield* Queue.take(questions)).answer,
      new TextGenerationError({ operation: "unsavedChat", detail: "Claude stopped." }),
    );
    yield* Queue.take(questions);
    assert.lengthOf(yield* Queue.takeAll(chats), 2);
  }).pipe(Effect.scoped),
);

it.effect("reads an answer that says it has no slip", () =>
  Effect.gen(function* () {
    const { source, questions, decisions } = yield* openSource;
    yield* source.changed(false);
    const answer = '{"actions":[{"kind":"start","goal":"Open Mail"}],"slip":null}';
    yield* Deferred.succeed((yield* Queue.take(questions)).answer, answer);
    assert.deepStrictEqual(yield* Queue.take(decisions), {
      actions: [{ kind: "start", goal: "Open Mail" }],
    });
  }).pipe(Effect.scoped),
);

it.effect("records what became of each question, and never what a provider said", () => {
  const events: Parameters<typeof TandemTelemetry.layerTest>[0] = [];
  return Effect.gen(function* () {
    const { source, questions, decisions } = yield* openSource;
    yield* source.changed(false);
    yield* Queue.take(questions);
    yield* TestClock.adjust("400 millis");
    yield* source.changed(true);
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed((yield* Queue.take(questions)).answer, '{"actions":[]}');
    yield* Queue.take(decisions);
    yield* source.changed(false);
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed((yield* Queue.take(questions)).answer, "Sure, texting Alex.");
    yield* source.changed(false);
    yield* TestClock.adjust("1 second");
    yield* Deferred.fail(
      (yield* Queue.take(questions)).answer,
      new TextGenerationError({ operation: "unsavedChat", detail: "Could not text Alex." }),
    );
    yield* Queue.take(questions);
    assert.deepStrictEqual(
      events.map(({ event, properties }) => [event, properties["outcome"], properties["reason"]]),
      [
        ["tandem.decision", "overtaken", undefined],
        ["tandem.decision", "decided", undefined],
        ["tandem.decision", "undecided", undefined],
        ["tandem.decision", "failed", "provider-error"],
      ],
    );
    assert.strictEqual(events[0]?.properties["ms"], 400);
  }).pipe(Effect.scoped, Effect.provide(TandemTelemetry.layerTest(events)));
});
