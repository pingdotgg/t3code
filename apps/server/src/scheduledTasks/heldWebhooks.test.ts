import { describe, expect, it } from "@effect/vitest";
import { Identity, Timestamp } from "@t3tools/spacetime-relay/sdk";
import type { HeldHook } from "@t3tools/spacetime-relay/bindings/types";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ScheduledTaskWebhookDeliveryId } from "@t3tools/contracts";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SpacetimeRelay from "../relay/SpacetimeRelay.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as HeldWebhooks from "./heldWebhooks.ts";
import {
  ScheduledTaskService,
  type WebhookTriggerRequest,
  type WebhookTriggerResult,
} from "./ScheduledTaskService.ts";

const RECEIVED_AT = "2026-11-20T10:00:00.000Z";
const receivedAtMillis = DateTime.toEpochMillis(DateTime.makeUnsafe(RECEIVED_AT));
const hook = (id: bigint): HeldHook => ({
  id,
  environment: Identity.zero(),
  hookId: "scheduled-task:hook",
  token: "tok",
  method: "POST",
  query: "ref=main",
  headers: JSON.stringify({ "x-hub-signature-256": "sha256=abc" }),
  body: new TextEncoder().encode("{}"),
  receivedAt: new Timestamp(BigInt(receivedAtMillis) * 1000n),
});

const accepted: WebhookTriggerResult = {
  _tag: "accepted",
  deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:1"),
  outcome: "accepted",
};

const run = (results: Array<WebhookTriggerResult>, pending = () => true) =>
  Effect.gen(function* () {
    const held = yield* Queue.unbounded<HeldHook>();
    const acked = yield* Queue.unbounded<bigint>();
    const requests: Array<WebhookTriggerRequest> = [];
    const triggered = yield* Queue.unbounded<void>();
    const checked = yield* Queue.unbounded<bigint>();
    const relay = {
      ...SpacetimeRelay.SpacetimeRelay.defaultValue(),
      heldHooks: Stream.fromQueue(held),
      ackHeldHook: (id: bigint) => Queue.offer(acked, id).pipe(Effect.asVoid),
      heldHookPending: (id: bigint) => Queue.offer(checked, id).pipe(Effect.as(pending())),
    };
    yield* Layer.build(
      HeldWebhooks.layer.pipe(
        Layer.provide(
          Layer.mock(ScheduledTaskService)({
            triggerWebhook: (request) =>
              Effect.sync(() => {
                requests.push(request);
                return results.shift() ?? accepted;
              }).pipe(Effect.tap(() => Queue.offer(triggered, undefined))),
          }),
        ),
        Layer.provide(Layer.mock(Workflows.Workflows)({})),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(Layer.succeed(SpacetimeRelay.SpacetimeRelay, relay)),
      ),
    );
    return { held, acked, requests, triggered, checked };
  });

describe("held webhooks", () => {
  it.effect("delivers a held request as T3 Connect received it, then acknowledges it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { held, acked, requests } = yield* run([]);
        yield* Queue.offer(held, hook(7n));
        expect(yield* Queue.take(acked)).toBe(7n);
        expect(requests[0]).toMatchObject({
          hookId: "scheduled-task:hook",
          token: "tok",
          query: "ref=main",
          headers: { "x-hub-signature-256": "sha256=abc" },
          bodyText: "{}",
          relayDeliveryId: "held:7",
          receivedAt: RECEIVED_AT,
        });
      }),
    ),
  );

  it.effect("keeps a rate-limited request held until a retry gets through", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(receivedAtMillis);
        const { held, acked, requests, triggered } = yield* run([
          { _tag: "rate_limited", outcome: "rate_limited" },
        ]);
        yield* Queue.offer(held, hook(8n));
        yield* Queue.take(triggered);
        expect(yield* Queue.size(acked)).toBe(0);
        yield* TestClock.adjust("30 seconds");
        expect(yield* Queue.take(acked)).toBe(8n);
        expect(requests).toHaveLength(2);
      }),
    ),
  );

  it.effect("stops retrying a request T3 Connect dropped while it waited", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(receivedAtMillis);
        const { held, acked, requests, triggered, checked } = yield* run(
          [{ _tag: "rate_limited", outcome: "rate_limited" }],
          () => false,
        );
        yield* Queue.offer(held, hook(9n));
        yield* Queue.take(triggered);
        yield* TestClock.adjust("30 seconds");
        expect(yield* Queue.take(checked)).toBe(9n);
        yield* Queue.offer(held, hook(12n));
        expect(yield* Queue.take(acked)).toBe(12n);
        expect(requests.map((request) => request.relayDeliveryId)).toEqual(["held:9", "held:12"]);
      }),
    ),
  );

  it.effect("delivers a request listed again on reconnect once, not once per listing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(receivedAtMillis);
        const { held, acked, requests, triggered } = yield* run([
          { _tag: "rate_limited", outcome: "rate_limited" },
        ]);
        yield* Queue.offer(held, hook(10n));
        yield* Queue.take(triggered);
        yield* Queue.offer(held, hook(10n));
        // Handled after the listing again, so that one was skipped by then.
        yield* Queue.offer(held, hook(11n));
        expect(yield* Queue.take(acked)).toBe(11n);
        yield* TestClock.adjust("30 seconds");
        expect(yield* Queue.take(acked)).toBe(10n);
        expect(requests.map((request) => request.relayDeliveryId)).toEqual([
          "held:10",
          "held:11",
          "held:10",
        ]);
      }),
    ),
  );
});
