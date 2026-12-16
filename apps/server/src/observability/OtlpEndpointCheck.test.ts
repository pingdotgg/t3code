import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";

import * as OtlpEndpointCheck from "./OtlpEndpointCheck.ts";

it.effect("refuses an endpoint probe without contacting the collector", () =>
  Effect.gen(function* () {
    const service = yield* OtlpEndpointCheck.OtlpEndpointCheck;
    expect(
      yield* service.check({ signal: "traces", url: "https://collector.example.test/v1/traces" }),
    ).toEqual({ _tag: "Unreachable", timedOut: false });
  }).pipe(
    Effect.provide(
      OtlpEndpointCheck.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.die(new Error(`Unexpected endpoint probe: ${request.url}`)),
            ),
          ),
        ),
      ),
    ),
  ),
);
