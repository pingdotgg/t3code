import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "@effect/vitest";

import type { RpcSession } from "../rpc/session.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { connectOverRoutes, type RouteCheck } from "./driver.ts";
import { BearerConnectionTarget, type PreparedConnection } from "./model.ts";

const connectsThroughCompatibleRoute = Effect.gen(function* () {
  const environmentId = EnvironmentId.make("environment-1");
  const label = "Host";
  const address = (name: string) => {
    const httpBaseUrl = `https://${name}.example.test`;
    const wsBaseUrl = `wss://${name}.example.test`;
    const connectionId = `bearer:${environmentId}:${httpBaseUrl}`;
    return {
      target: new BearerConnectionTarget({ environmentId, label, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({ environmentId, label, connectionId, httpBaseUrl, wsBaseUrl }),
      ),
    };
  };
  const preferred = address("preferred");
  const alternate = address("alternate");
  const prepared: PreparedConnection = {
    environmentId,
    label,
    target: preferred.target,
    httpBaseUrl: "https://preferred.example.test",
    socketUrl: "wss://preferred.example.test/ws",
    httpAuthorization: null,
  };
  const outdated = orchestrationProtocolCompatibilityError({
    environmentId,
    label,
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    capabilities: { repositoryIdentity: true, serverSelfUpdate: "boot-service" },
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
  })!;

  let alternateTried = false;
  const outcome = yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* connectOverRoutes(
        { ...preferred, enabled: true, alternateRoutes: [alternate] },
        (route) =>
          Effect.sleep(route.target === preferred.target ? "700 millis" : "600 millis").pipe(
            Effect.as<RouteCheck>("answered"),
          ),
        (route) =>
          route.target === alternate.target
            ? Effect.fail(outdated).pipe(
                Effect.ensuring(Effect.sync(() => (alternateTried = true))),
              )
            : Effect.succeed({ prepared, session: {} as RpcSession }),
      ).pipe(Effect.scoped, Effect.result, Effect.forkChild);

      yield* TestClock.adjust("700 millis");
      return yield* Fiber.join(connection);
    }),
  );

  expect(
    outcome._tag === "Success" ? outcome.success.prepared.httpBaseUrl : outcome.failure.reason,
  ).toBe("https://preferred.example.test");
  expect(alternateTried).toBe(true);
});

it.effect(
  "connects through a compatible saved address when an outdated alternate answers first",
  () => connectsThroughCompatibleRoute,
);
