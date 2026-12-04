import { WS_METHODS, type EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import type { ProblemAnalyticsSend } from "./transport.ts";

const PER_SERVER_TIMEOUT = "8 seconds";

let current: ProblemAnalyticsSend | null = null;

// Release builds have no other window into this path: each reason a post stops is logged once
// per app run, so logcat or the console shows where reports end without flooding it.
const logged = new Set<string>();
const once = (key: string, log: Effect.Effect<void>) =>
  Effect.suspend(() => {
    if (logged.has(key)) return Effect.void;
    logged.add(key);
    return log;
  });

/** Sends through the connection runtime once it is up; null before, so the SDK keeps its queue. */
export const sendProblemAnalytics: ProblemAnalyticsSend = (route, body) => {
  if (current !== null) return current(route, body);
  Effect.runSync(
    once(
      "no-sender",
      Effect.logWarning("[problem-analytics] no connection runtime yet; reports stay queued"),
    ),
  );
  return Promise.resolve(null);
};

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
          if (entries.size === 0) {
            yield* once(
              "no-environment",
              Effect.logWarning("[problem-analytics] no environment to send reports through"),
            );
          }
          for (const environmentId of entries.keys()) {
            const result = yield* registry
              .run(
                environmentId as EnvironmentId,
                request(WS_METHODS.analyticsForward, { route, body }),
              )
              .pipe(
                Effect.timeout(PER_SERVER_TIMEOUT),
                Effect.catchCause((cause) => {
                  const reason = Cause.pretty(cause).split("\n")[0]?.slice(0, 200) ?? "";
                  return once(
                    `failed:${environmentId}:${reason}`,
                    Effect.logWarning(
                      `[problem-analytics] ${environmentId} did not take a ${route}: ${reason}`,
                    ),
                  ).pipe(Effect.as(null));
                }),
              );
            if (result !== null && result.status !== 0) {
              yield* once(
                "delivered",
                Effect.logInfo(`[problem-analytics] first ${route} delivered (${result.status})`),
              );
              return result;
            }
            if (result !== null) {
              yield* once(
                `unforwarded:${environmentId}`,
                Effect.logWarning(
                  `[problem-analytics] ${environmentId} could not forward (no gils-hosts token or the Worker failed)`,
                ),
              );
            }
          }
          return null;
        }),
      );
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        current = send;
      }),
      () =>
        Effect.suspend(() => {
          if (current !== send) return Effect.void;
          current = null;
          return Effect.logWarning(
            "[problem-analytics] connection runtime closed; reports stay queued",
          );
        }),
    );
  }),
);
