import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import { isAgentActivityPublish, makePublishShedder } from "./publishShedding.ts";

const respondAfter = (seconds: number, status: number) =>
  Effect.sleep(`${seconds} seconds`).pipe(Effect.as(HttpServerResponse.empty({ status })));

it.effect("sheds slow publishes and reopens only after one is stored quickly", () =>
  Effect.gen(function* () {
    const shedder = makePublishShedder();
    const publish = Effect.fnUntraced(function* (seconds: number, status: number) {
      const fiber = yield* Effect.forkChild(
        shedder(
          respondAfter(seconds, status),
          Effect.succeed(HttpServerResponse.empty({ status: 429 })),
        ),
      );
      yield* TestClock.adjust(`${seconds} seconds`);
      return (yield* Fiber.join(fiber)).status;
    });

    // Lone slow publishes happen on a healthy relay.
    expect(yield* publish(9, 504)).toBe(504);
    expect(yield* publish(9, 504)).toBe(504);
    expect(yield* publish(0, 200)).toBe(200);
    expect(yield* publish(9, 504)).toBe(504);
    expect(yield* publish(9, 504)).toBe(504);
    expect(yield* publish(9, 504)).toBe(504);
    expect(yield* publish(0, 200)).toBe(429);

    // The probe is still slow, so shedding continues.
    yield* TestClock.adjust("30 seconds");
    expect(yield* publish(9, 504)).toBe(504);
    expect(yield* publish(0, 200)).toBe(429);

    // A cached 401 does not touch the database, so it does not end shedding.
    yield* TestClock.adjust("30 seconds");
    expect(yield* publish(0, 401)).toBe(401);
    expect(yield* publish(0, 200)).toBe(429);

    yield* TestClock.adjust("30 seconds");
    expect(yield* publish(0, 200)).toBe(200);
    expect(yield* publish(0, 200)).toBe(200);
  }),
);

it("matches only the host publish route", () => {
  const url = "/v1/environments/env-1/threads/thread%2F1/agent-activity";
  expect(isAgentActivityPublish({ method: "POST", url })).toBe(true);
  expect(isAgentActivityPublish({ method: "POST", url: `https://relay.example.test${url}` })).toBe(
    true,
  );
  expect(isAgentActivityPublish({ method: "GET", url: "/v1/mobile/agent-activity" })).toBe(false);
  expect(isAgentActivityPublish({ method: "POST", url: "/v1/environments/env-1/connect" })).toBe(
    false,
  );
});
