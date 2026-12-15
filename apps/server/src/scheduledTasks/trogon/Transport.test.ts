import { assert, it } from "@effect/vitest";
import { AckPolicy } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { acceptsConsumer, handleDelivery, readConfig, type Delivery } from "./Transport.ts";

const config = { owner: "west" };

function fixture() {
  const outcome: Array<string> = [];
  const message = {
    subject: "t3code.due.v1.service.west.task1",
    headers: headers(),
    ack: () => outcome.push("ack"),
    nak: (ms?: number) => outcome.push(`nak:${ms}`),
    term: () => outcome.push("term"),
    working: () => outcome.push("working"),
  };
  message.headers.set("Trogon-Schedule-Id", "a".repeat(32));
  message.headers.set("Trogon-Schedule-Occurrence-Sequence", "9007199254740993");
  message.headers.set("Trogon-Schedule-Occurrence-At", "2026-12-15T03:00:00Z");
  return { message, outcome };
}

it.effect("requires an explicit owner token when opting in to Trogon", () =>
  Effect.gen(function* () {
    const configured = (env: Record<string, string>) =>
      readConfig.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));
    assert.isUndefined(yield* configured({}));
    assert.deepEqual(
      yield* configured({ T3CODE_TASK_CLOCK: "trogon", T3CODE_TROGON_OWNER: config.owner }),
      config,
    );
    yield* configured({ T3CODE_TASK_CLOCK: "trogon", T3CODE_TROGON_OWNER: "west.*" }).pipe(
      Effect.flip,
    );
  }),
);

it("refuses broad or lossy pre-provisioned consumers", () => {
  const settings = {
    durable_name: "t3code_due_west",
    filter_subject: "t3code.due.v1.service.west.*",
    ack_policy: AckPolicy.Explicit,
  };
  assert.isTrue(acceptsConsumer(config, settings));
  assert.isFalse(
    acceptsConsumer(config, { ...settings, filter_subject: "t3code.due.v1.service.*.*" }),
  );
  assert.isFalse(
    acceptsConsumer(config, { ...settings, filter_subjects: ["t3code.due.v1.service.east.*"] }),
  );
  assert.isFalse(acceptsConsumer(config, { ...settings, ack_policy: AckPolicy.All }));
  assert.isFalse(acceptsConsumer(config, { ...settings, max_deliver: 1 }));
});

it.effect("maintains the delivery lease until the occurrence has committed", () =>
  Effect.gen(function* () {
    const { message, outcome } = fixture();
    message.headers.set("Trogon-Schedule-Occurrence-Expired", "true");
    const commit = yield* Deferred.make<boolean>();
    const started = yield* Deferred.make<Delivery>();
    const processing = yield* handleDelivery(
      config,
      message,
      (delivery) =>
        Deferred.succeed(started, delivery).pipe(Effect.andThen(Deferred.await(commit))),
      1000,
    ).pipe(Effect.forkChild);
    assert.deepEqual(yield* Deferred.await(started), {
      subject: message.subject,
      scheduleId: "a".repeat(32),
      sequence: "9007199254740993",
      at: "2026-12-15T03:00:00.000Z",
      expired: true,
    });
    yield* TestClock.adjust("1 second");
    assert.deepEqual(outcome, ["working"]);
    yield* Deferred.succeed(commit, true);
    yield* Fiber.join(processing);
    assert.deepEqual(outcome, ["working", "ack"]);
  }),
);

it.effect("defers retry on a failed write and leaves interrupted work unacknowledged", () =>
  Effect.gen(function* () {
    const { message, outcome } = fixture();
    yield* handleDelivery(config, message, () => Effect.fail("storage"), 1000);
    assert.deepEqual(outcome, ["nak:5000"]);
    const started = yield* Deferred.make<void>();
    const processing = yield* handleDelivery(
      config,
      message,
      () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      1000,
    ).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(processing);
    assert.deepEqual(outcome, ["nak:5000"]);
  }),
);

it.effect("terminates a foreign subject or ambiguous occurrence without dispatch", () =>
  Effect.gen(function* () {
    const { message, outcome } = fixture();
    const unexpected = () => Effect.die("unexpected dispatch");
    yield* handleDelivery({ owner: "east" }, message, unexpected, 1000);
    message.headers.append("trogon-schedule-id", "b".repeat(32));
    yield* handleDelivery(config, message, unexpected, 1000);
    assert.deepEqual(outcome, ["term", "term"]);
  }),
);
