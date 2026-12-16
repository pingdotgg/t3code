// oxlint-disable-next-line effecttsgo/node-builtin-import -- Tests sign payloads with node's HMAC.
import * as NodeCrypto from "node:crypto";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as LinearAgentIngress from "./LinearAgentIngress.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";
import { fakeOAuth, memoryStore } from "./testKit.ts";
import type { LinearWebhookPayload } from "./webhookEvent.ts";

const TOKEN = "path-token";
const SECRET = "webhook-secret";

const sign = (body: string, secret = SECRET) =>
  NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");

const bodyAt = (webhookTimestamp: number) =>
  JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    webhookTimestamp,
    agentSession: { id: "session-1" },
  });

const request = (
  body: string,
  options: {
    readonly token?: string;
    readonly signature?: string;
    readonly delivery?: string;
  } = {},
) => ({
  pathToken: options.token ?? TOKEN,
  headers: {
    "linear-signature": options.signature ?? sign(body),
    "linear-delivery": options.delivery ?? "delivery-1",
  },
  body: new TextEncoder().encode(body),
});

/** Ingress over a real store, with a sink the test controls. */
const harness = (handle: (payload: LinearWebhookPayload) => Effect.Effect<void>) =>
  LinearAgentIngress.layer.pipe(
    Layer.provideMerge(memoryStore),
    Layer.provide(
      fakeOAuth({
        pathToken: () => Effect.succeed(TOKEN),
        readSecret: () => Effect.succeed(SECRET),
      }),
    ),
    Layer.provide(Layer.succeed(LinearAgentIngress.LinearAgentEventSink, { handle })),
    Layer.provide(PlatformNodeCrypto.layerMac),
    Layer.provide(PlatformNodeCrypto.layerDigest),
  );

describe("LinearAgentIngress", () => {
  it.effect("verifies token, signature, timestamp and duplicates", () =>
    Effect.gen(function* () {
      const ingress = yield* LinearAgentIngress.LinearAgentIngress;
      const deliver = (...args: Parameters<typeof request>) => ingress.deliver(request(...args));
      const body = bodyAt(0);
      assert.strictEqual(yield* deliver(body, { token: "wrong" }), "not_found");
      assert.strictEqual(yield* deliver(body, { signature: sign(body, "other") }), "unauthorized");
      assert.strictEqual(yield* deliver(body, { signature: "zz" }), "unauthorized");
      const stale = bodyAt(LinearAgentIngress.TIMESTAMP_TOLERANCE_MS + 1);
      assert.strictEqual(yield* deliver(stale), "stale");
      assert.strictEqual(yield* deliver("not json", { signature: sign("not json") }), "invalid");
      assert.strictEqual(yield* deliver(body), "accepted");
      assert.strictEqual(yield* deliver(body), "duplicate");
      // A replay under a fresh delivery id is the same signed bytes.
      assert.strictEqual(yield* deliver(body, { delivery: "delivery-2" }), "duplicate");
      // Linear retries a stored delivery after the timestamp window: still a duplicate.
      yield* TestClock.adjust(LinearAgentIngress.TIMESTAMP_TOLERANCE_MS * 2);
      assert.strictEqual(yield* deliver(body), "duplicate");
    }).pipe(Effect.provide(harness(() => Effect.void))),
  );

  it.effect("acknowledges while a slow handler is still running", () => {
    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const ingress = yield* LinearAgentIngress.LinearAgentIngress;
      assert.strictEqual(yield* ingress.deliver(request(bodyAt(0))), "accepted");
      yield* Deferred.await(started);
      // The handler is still blocked, yet the delivery was acknowledged and stored.
      assert.isFalse(yield* Deferred.isDone(release));
      const store = yield* LinearAgentStore.LinearAgentStore;
      assert.strictEqual((yield* store.unprocessedDeliveries(0)).length, 1);
      yield* Deferred.succeed(release, undefined);
    }).pipe(
      Effect.provide(
        harness(() =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      ),
    );
  });

  it.effect("runs a stored, unprocessed delivery again after a restart", () => {
    const seen: Array<string | undefined> = [];
    return Effect.gen(function* () {
      const store = yield* LinearAgentStore.LinearAgentStore;
      yield* store.claimDelivery("delivery-9", 0, bodyAt(0));
      const ingress = yield* LinearAgentIngress.LinearAgentIngress;
      yield* Fiber.join(yield* ingress.resume);
      assert.deepStrictEqual(seen, ["session-1"]);
      assert.strictEqual((yield* store.unprocessedDeliveries(0)).length, 0);
    }).pipe(
      Effect.provide(
        harness((payload) =>
          Effect.sync(() => {
            seen.push(payload.agentSession?.id);
          }),
        ),
      ),
    );
  });
});
