/**
 * Verifies and stores Linear agent webhook deliveries, answers fast, and processes them
 * asynchronously. Stored but unprocessed deliveries are run again after a restart.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";

import {
  constantTimeEquals,
  verifyWebhookSignature,
} from "../scheduledTasks/webhookVerification.ts";
import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";
import { decodeWebhookPayload, type LinearWebhookPayload } from "./webhookEvent.ts";
import { parseJson } from "./LinearAgentStore.ts";

export const TIMESTAMP_TOLERANCE_MS = 60_000;
const DELIVERY_TTL_MS = 7 * 24 * 60 * 60_000;
const OUTBOX_TTL_MS = 7 * 24 * 60 * 60_000;
/** A finished session's mirror keys are dropped this long after it last changed. */
const MIRROR_TTL_MS = 30 * 24 * 60 * 60_000;
const PRUNE_EVERY = "6 hours";

export type IngressOutcome =
  | "accepted"
  | "duplicate"
  | "unauthorized"
  | "not_found"
  | "stale"
  | "invalid";

/** Receives verified, deduplicated events. Provided by the session handler. */
export class LinearAgentEventSink extends Context.Service<
  LinearAgentEventSink,
  { readonly handle: (payload: LinearWebhookPayload) => Effect.Effect<void> }
>()("t3/linearAgent/LinearAgentIngress/LinearAgentEventSink") {}

export class LinearAgentIngress extends Context.Service<
  LinearAgentIngress,
  {
    readonly deliver: (input: {
      readonly pathToken: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Uint8Array;
    }) => Effect.Effect<IngressOutcome>;
    /**
     * Runs deliveries that were stored but not processed before a restart, in the order they
     * arrived, and starts pruning old deliveries. Returns the replay's fiber.
     */
    readonly resume: Effect.Effect<Fiber.Fiber<void>>;
  }
>()("t3/linearAgent/LinearAgentIngress") {}

const make = Effect.gen(function* () {
  const store = yield* LinearAgentStore.LinearAgentStore;
  const oauth = yield* LinearAgentOAuth.LinearAgentOAuth;
  const sink = yield* LinearAgentEventSink;
  const scope = yield* Effect.scope;
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;
  const crypto = <A, E>(effect: Effect.Effect<A, E, Digest.Digest | Mac.Mac>) =>
    effect.pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Mac.Mac, mac));

  const process = (deliveryId: string, payload: LinearWebhookPayload) =>
    sink.handle(payload).pipe(
      Effect.andThen(store.markDeliveryProcessed(deliveryId)),
      Effect.catchCause((cause) =>
        Effect.logWarning("Linear agent event failed", { deliveryId, cause }),
      ),
    );

  const deliver: LinearAgentIngress["Service"]["deliver"] = Effect.fn("LinearAgentIngress.deliver")(
    function* (input) {
      const expectedToken = yield* oauth.pathToken(false).pipe(Effect.option);
      if (Option.isNone(expectedToken)) return "not_found" as const;
      const tokenOk = yield* crypto(constantTimeEquals(input.pathToken, expectedToken.value)).pipe(
        Effect.orElseSucceed(() => false),
      );
      if (!tokenOk) return "not_found" as const;

      const secret = yield* oauth.readSecret(LinearAgentOAuth.WEBHOOK_SECRET);
      if (secret === null) return "not_found" as const;
      const signed = yield* crypto(
        verifyWebhookSignature({
          signature: { header: "linear-signature", prefix: "", encoding: "hex" },
          secret,
          headers: input.headers,
          body: input.body,
        }),
      ).pipe(Effect.orElseSucceed(() => false));
      if (!signed) return "unauthorized" as const;

      const bodyText = new TextDecoder().decode(input.body);
      const decoded = decodeWebhookPayload(parseJson<unknown>(bodyText, null));
      if (Option.isNone(decoded)) return "invalid" as const;
      const payload = decoded.value;
      const deliveryId = input.headers["linear-delivery"];
      if (deliveryId === undefined || deliveryId === "") return "invalid" as const;

      // A replay under a fresh delivery header carries the same signed bytes.
      const bodyKey = `body:${yield* digest.digestHex(Digest.sha256, input.body)}`;
      // Before the timestamp check: Linear's retry of a stored delivery is a duplicate, not stale.
      if ((yield* store.hasDelivery(deliveryId)) || (yield* store.hasDelivery(bodyKey))) {
        return "duplicate" as const;
      }

      const now = yield* Clock.currentTimeMillis;
      const sentAt = payload.webhookTimestamp;
      if (typeof sentAt !== "number" || Math.abs(now - sentAt) > TIMESTAMP_TOLERANCE_MS) {
        return "stale" as const;
      }

      // The body row only marks the bytes as seen; the delivery row carries the work.
      const fresh = yield* store.claimDeliveryAndBody({
        deliveryId,
        bodyKey,
        now,
        payloadJson: bodyText,
      });
      if (!fresh) return "duplicate" as const;

      yield* process(deliveryId, payload).pipe(Effect.forkIn(scope));
      return "accepted" as const;
    },
  );

  // A database error is logged and the next run tries again; it must not end the schedule.
  const prune = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* store.pruneDeliveries(now - DELIVERY_TTL_MS);
    yield* store.pruneFinished({
      outboxBefore: now - OUTBOX_TTL_MS,
      sessionsBefore: DateTime.formatIso(DateTime.makeUnsafe(now - MIRROR_TTL_MS)),
    });
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Linear agent prune failed", { cause })));

  const resume: LinearAgentIngress["Service"]["resume"] = Effect.gen(function* () {
    yield* prune;
    yield* Effect.repeat(prune, Schedule.spaced(PRUNE_EVERY)).pipe(
      Effect.delay(PRUNE_EVERY),
      Effect.forkIn(scope),
    );
    const now = yield* Clock.currentTimeMillis;
    const pending = yield* store.unprocessedDeliveries(now - DELIVERY_TTL_MS);
    const replay = Effect.forEach(
      pending,
      (row) => {
        const decoded = decodeWebhookPayload(parseJson<unknown>(row.payloadJson, null));
        return Option.isNone(decoded)
          ? store.markDeliveryProcessed(row.deliveryId)
          : process(row.deliveryId, decoded.value);
      },
      { discard: true },
    );
    return yield* replay.pipe(Effect.forkIn(scope));
  });

  return LinearAgentIngress.of({ deliver, resume });
});

export const layer = Layer.effect(LinearAgentIngress, make);
