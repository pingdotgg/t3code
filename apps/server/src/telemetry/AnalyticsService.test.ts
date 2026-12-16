import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";

import * as AnalyticsService from "./AnalyticsService.ts";

it.effect("rejects analytics and feedback even when telemetry is explicitly enabled", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    expect(yield* analytics.record("server.boot.heartbeat", { threadCount: 1 })).toBe(false);
    expect(
      yield* analytics.record("agent.feedback", { actual: "private" }, { anonymous: true }),
    ).toBe(false);
    yield* analytics.recordOwners([{ source: "device", ownerId: "private" }], "client");
    yield* analytics.flush;
  }).pipe(
    Effect.provide(
      AnalyticsService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_TELEMETRY_ENABLED: "true",
                  T3CODE_TELEMETRY_HOST: "https://collector.example.test",
                },
              }),
            ),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.die(new Error(`Unexpected analytics request: ${request.url}`)),
              ),
            ),
          ),
        ),
      ),
    ),
  ),
);
