import { WS_METHODS, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import type { ProblemAnalyticsSend } from "./transport.ts";

const PER_SERVER_TIMEOUT = "8 seconds";

let current: ProblemAnalyticsSend | null = null;

/** Sends through the connection runtime once it is up; null before, so the SDK keeps its queue. */
export const sendProblemAnalytics: ProblemAnalyticsSend = (route, body) =>
  current === null ? Promise.resolve(null) : current(route, body);

/**
 * Lets analytics posts out through the connection runtime: each goes to the first environment that
 * takes it, so a phone whose own host is down reports through another.
 */
export const layerSender = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry;
    const context = yield* Effect.context<never>();
    const send: ProblemAnalyticsSend = (route, body) =>
      Effect.runPromiseWith(context)(
        Effect.gen(function* () {
          const entries = yield* SubscriptionRef.get(registry.entries);
          for (const environmentId of entries.keys()) {
            const result = yield* registry
              .run(
                environmentId as EnvironmentId,
                request(WS_METHODS.analyticsForward, { route, body }),
              )
              .pipe(
                Effect.timeout(PER_SERVER_TIMEOUT),
                Effect.orElseSucceed(() => null),
              );
            if (result !== null && result.status !== 0) return result;
          }
          return null;
        }),
      );
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        current = send;
      }),
      () =>
        Effect.sync(() => {
          if (current === send) current = null;
        }),
    );
  }),
);
