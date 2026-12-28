import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";

const SLOW_PUBLISH_MS = 3_000;
const SLOW_PUBLISHES_TO_SHED = 3;
const SHED_MS = 30_000;

const PUBLISH_PATH = /^\/v1\/environments\/[^/]+\/threads\/[^/]+\/agent-activity$/;

export const isAgentActivityPublish = (request: {
  readonly method: string;
  readonly url: string;
}): boolean =>
  request.method === "POST" && PUBLISH_PATH.test(new URL(request.url, "http://relay").pathname);

/**
 * Answers publishes with `shed` while they run slowly, before they reach Postgres. Publishes are
 * about half of the relay's queries and hosts resend the latest state later, so they give way
 * first. While shedding, one publish per `SHED_MS` still runs to see if the database recovered.
 */
export const makePublishShedder = () => {
  let slowInARow = 0;
  let shedUntilMs = 0;
  return Effect.fnUntraced(function* <E, R, E2, R2>(
    publish: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
    shed: Effect.Effect<HttpServerResponse.HttpServerResponse, E2, R2>,
  ) {
    const startedMs = yield* Clock.currentTimeMillis;
    if (startedMs < shedUntilMs) return yield* shed;
    if (shedUntilMs > 0) shedUntilMs = startedMs + SHED_MS;
    return yield* publish.pipe(
      Effect.onExit((exit) =>
        Effect.map(Clock.currentTimeMillis, (endedMs) => {
          if (endedMs - startedMs >= SLOW_PUBLISH_MS) {
            slowInARow += 1;
            if (slowInARow >= SLOW_PUBLISHES_TO_SHED) shedUntilMs = endedMs + SHED_MS;
          } else if (Exit.isSuccess(exit) && exit.value.status < 300) {
            // Only a stored publish proves the database is keeping up; a cached 401 never reads it.
            slowInARow = 0;
            shedUntilMs = 0;
          }
        }),
      ),
    );
  });
};
