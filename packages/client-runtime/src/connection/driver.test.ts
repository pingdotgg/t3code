import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    connectionId,
  });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("ConnectionDriver", () => {
  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepare: (entry) =>
                Effect.succeed({
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: "http://127.0.0.1:1",
                  socketUrl: "ws://127.0.0.1:1/ws",
                  httpAuthorization: null,
                  target: entry.target,
                } satisfies PreparedConnection),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
                ),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
            // SSH routes have no HTTP check, so the driver never sends a request.
            FetchHttpClient.layer,
          ),
        ),
      );

      yield* driver
        .connect(ENTRY, (progress) => Ref.update(stages, (all) => [...all, progress.stage]))
        .pipe(Effect.scoped, Effect.flip);

      expect(yield* Ref.get(stages)).toEqual([
        "preparing",
        "preparing",
        "opening",
        "preparing",
        "opening",
      ]);
    }),
  );

  it.effect("a silent route's network failure does not hide an answered route's refusal", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      });
      const attempted: Array<string> = [];
      const error = yield* ConnectionDriver.connectOverRoutes(
        ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target ? "answered" : "silent",
          ),
        (route) => {
          attempted.push(route.target.label);
          return route.target === ENTRY.target
            ? Effect.fail(refused)
            : Effect.fail(
                new ConnectionTransientError({ reason: "transport", detail: "Timed out." }),
              );
        },
      ).pipe(Effect.scoped, Effect.flip);

      // A refusal does not retry, so the silent route still gets its chance to connect.
      expect(attempted).toHaveLength(2);
      expect(error).toBe(refused);
    }),
  );

  it.effect("connects over a late-answering route without waiting for still-silent routes", () =>
    Effect.gen(function* () {
      const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
      const dead = new BearerConnectionTarget({ ...environment, connectionId: "dead-tailnet" });
      const slow = new BearerConnectionTarget({ ...environment, connectionId: "slow-lan" });
      const connection = {
        prepared: { target: slow } as PreparedConnection,
        session: {} as RpcSession.RpcSession,
      };
      let deadCheckInterrupted = false;
      const attempted: Array<string> = [];

      const fiber = yield* ConnectionDriver.connectOverRoutes(
        {
          target: dead,
          profile: Option.none(),
          enabled: true,
          alternateRoutes: [{ target: slow, profile: Option.none() }],
        },
        (route) =>
          route.target === dead
            ? Effect.sleep("2500 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("silent"),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    deadCheckInterrupted = true;
                  }),
                ),
              )
            : Effect.sleep("600 millis").pipe(Effect.as<ConnectionDriver.RouteCheck>("answered")),
        (route) => {
          attempted.push(route.target === dead ? "dead-tailnet" : "slow-lan");
          return Effect.succeed(connection);
        },
      ).pipe(Effect.scoped, Effect.forkChild);

      yield* TestClock.adjust("600 millis");

      const exit = fiber.pollUnsafe();
      expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
        connection.prepared,
      );
      expect(attempted).toEqual(["slow-lan"]);
      expect(deadCheckInterrupted).toBe(true);
    }),
  );

  it.effect.each([
    { routeOrder: "responsive", expected: ["fallback", "first-late", "second-late"] },
    { routeOrder: "saved", expected: ["first-late", "second-late"] },
  ] as const)(
    "uses $routeOrder order when preferred routes answer after the head start",
    ({ routeOrder, expected }) =>
      Effect.gen(function* () {
        const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
        const firstLate = new BearerConnectionTarget({
          ...environment,
          connectionId: "first-late",
        });
        const secondLate = new BearerConnectionTarget({
          ...environment,
          connectionId: "second-late",
        });
        const stillSilent = new BearerConnectionTarget({
          ...environment,
          connectionId: "still-silent",
        });
        const fallback = new BearerConnectionTarget({ ...environment, connectionId: "fallback" });
        const connection = {
          prepared: { target: secondLate } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const attempted: Array<string> = [];

        const fiber = yield* ConnectionDriver.connectOverRoutes(
          {
            target: firstLate,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [
              { target: secondLate, profile: Option.none() },
              { target: stillSilent, profile: Option.none() },
              { target: fallback, profile: Option.none() },
            ],
          },
          (route) => {
            if (route.target === fallback)
              return Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
            if (route.target === firstLate)
              return Effect.sleep("600 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("answered"),
              );
            if (route.target === secondLate)
              return Effect.sleep("550 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("answered"),
              );
            return Effect.sleep("2500 millis").pipe(
              Effect.as<ConnectionDriver.RouteCheck>("silent"),
            );
          },
          (route) => {
            if (route.target === fallback) {
              attempted.push("fallback");
              return Effect.sleep("300 millis").pipe(
                Effect.andThen(
                  Effect.fail(
                    new ConnectionTransientError({
                      reason: "transport",
                      detail: "Fallback unavailable.",
                    }),
                  ),
                ),
              );
            }
            if (route.target === firstLate) {
              attempted.push("first-late");
              return Effect.fail(
                new ConnectionTransientError({
                  reason: "transport",
                  detail: "First route failed.",
                }),
              );
            }
            attempted.push("second-late");
            return Effect.succeed(connection);
          },
          routeOrder,
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("800 millis");

        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
          connection.prepared,
        );
        expect(attempted).toEqual(expected);
      }),
  );
});
