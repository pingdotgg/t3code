import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
  RelayConnectionTarget,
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
    { routeOrder: "responsive", expected: ["relay", "first-late", "second-late"] },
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
        const relay = new RelayConnectionTarget(environment);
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
              { target: relay, profile: Option.none() },
            ],
          },
          (route) => {
            if (route.target === relay)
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
            if (route.target === relay) {
              attempted.push("relay");
              return Effect.sleep("300 millis").pipe(
                Effect.andThen(
                  Effect.fail(
                    new ConnectionTransientError({
                      reason: "transport",
                      detail: "Relay unavailable.",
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

  describe("publish-only relay", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const relay = {
      target: new RelayConnectionTarget(environment),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "tunnel",
        failureCause: "tunnel_not_enabled",
        detail: "The host only publishes activity.",
      }),
    };
    const unreachable = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "unreachable" }),
      profile: Option.none(),
      failure: new ConnectionTransientError({
        reason: "transport",
        detail: "The host is restarting.",
      }),
    };

    it.effect.each([
      {
        name: "keeps the refusal when relay is the only route",
        primary: relay,
        alternates: [],
        expected: relay.failure,
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: unreachable.failure,
      },
    ])("$name", ({ primary, alternates, expected }) =>
      Effect.gen(function* () {
        const routes = [primary, ...alternates];
        const error = yield* ConnectionDriver.connectOverRoutes(
          {
            target: primary.target,
            profile: primary.profile,
            enabled: true,
            alternateRoutes: alternates,
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) => Effect.fail(routes.find(({ target }) => target === route.target)!.failure),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(expected);
      }),
    );

    it.effect("still tries a later silent direct route after the first one fails", () =>
      Effect.gen(function* () {
        const usable = new BearerConnectionTarget({ ...environment, connectionId: "usable" });
        const connection = {
          prepared: { target: usable } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            target: unreachable.target,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [{ target: usable, profile: Option.none() }, relay],
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) =>
            route.target === usable
              ? Effect.succeed(connection)
              : Effect.fail(route.target === relay.target ? relay.failure : unreachable.failure),
        ).pipe(Effect.scoped);

        expect(lease.prepared).toBe(connection.prepared);
      }),
    );
  });

  describe("header-authorized sockets", () => {
    const relay = new RelayConnectionTarget({
      environmentId: EnvironmentId.make("environment-1"),
      label: "Catalog Host",
    });
    const HOST = "https://host.example.test";

    // A DPoP connection that skipped the descriptor read, as the resolver prepares it.
    const headerConnection = (accessToken = "token"): PreparedConnection => ({
      environmentId: relay.environmentId,
      label: relay.label,
      httpBaseUrl: HOST,
      socketUrl: "wss://host.example.test/ws",
      socketHeaders: { authorization: `DPoP ${accessToken}`, dpop: "proof" },
      httpAuthorization: { _tag: "Dpop", accessToken, expiresAtEpochMs: Number.MAX_SAFE_INTEGER },
      target: relay,
    });

    const sessionFor = (label: string, orchestrationProtocolVersion: number) =>
      ({
        initialConfig: Effect.succeed({
          environment: { environmentId: relay.environmentId, label, orchestrationProtocolVersion },
        }),
        ready: Effect.void,
      }) as unknown as RpcSession.RpcSession;
    const validSession = sessionFor("Validated Host", ORCHESTRATION_PROTOCOL_VERSION);

    // Connects one route through test doubles. `validated` lists the sockets the platform was told about.
    const connect = Effect.fnUntraced(function* (doubles: {
      readonly prepareConnect: () => PreparedConnection;
      readonly prepare?: ConnectionResolver.ConnectionResolver["Service"]["prepare"];
      readonly session: (
        prepared: PreparedConnection,
      ) => Effect.Effect<RpcSession.RpcSession, ConnectionTransientError>;
      readonly authorization?: Partial<
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
      >;
    }) {
      const validated: Array<string> = [];
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepareConnect: () => Effect.sync(doubles.prepareConnect),
              ...(doubles.prepare === undefined ? {} : { prepare: doubles.prepare }),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({ connect: doubles.session }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
              renewDpopBeforeExpiry: () => Effect.never,
              ...doubles.authorization,
            }),
            Layer.succeed(RpcSession.HeaderSocketValidated, ({ socketUrl }) =>
              Effect.sync(() => {
                validated.push(socketUrl);
              }),
            ),
            FetchHttpClient.layer,
          ),
        ),
      );
      const result = yield* driver
        .connect({ target: relay, profile: Option.none(), enabled: true }, () => Effect.void)
        .pipe(Effect.scoped, Effect.result);
      return { result, validated };
    });

    const refusal = (httpStatus: number) =>
      new ConnectionTransientError({ reason: "transport", detail: "Refused.", httpStatus });

    it.effect("retries a refused header upgrade with a ticket for the same credential", () =>
      Effect.gen(function* () {
        const refusedHosts: Array<readonly [string, boolean]> = [];
        const { result, validated } = yield* connect({
          prepareConnect: () => {
            const { socketHeaders: _headers, ...byTicket } = headerConnection();
            return refusedHosts.length === 0
              ? headerConnection()
              : { ...byTicket, socketUrl: `${byTicket.socketUrl}?wsTicket=ticket-1` };
          },
          session: (prepared) =>
            prepared.socketHeaders === undefined
              ? Effect.succeed(validSession)
              : Effect.fail(refusal(401)),
          authorization: {
            setUpgradeHeadersRefused: (url, refused) =>
              Effect.sync(() => {
                refusedHosts.push([url, refused]);
              }),
          },
        });

        expect(result).toMatchObject({
          _tag: "Success",
          success: { prepared: { socketUrl: expect.stringContaining("wsTicket=ticket-1") } },
        });
        // The host keeps its ticket setting, and a ticket socket is no launch hint.
        expect(refusedHosts).toEqual([[HOST, true]]);
        expect(validated).toEqual([]);
      }),
    );

    it.effect("replaces a cached relay token whose socket failed", () =>
      Effect.gen(function* () {
        const evicted: Array<string> = [];
        const { result, validated } = yield* connect({
          prepareConnect: () =>
            evicted.length === 0
              ? { ...headerConnection("stale-token"), fromCachedRelayToken: true }
              : headerConnection("fresh-token"),
          session: (prepared) =>
            prepared.fromCachedRelayToken === true
              ? Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Dead tunnel." }),
                )
              : Effect.succeed(validSession),
          authorization: {
            evictCachedDpopToken: (_environmentId, token) =>
              Effect.sync(() => {
                evicted.push(token);
              }),
          },
        });

        expect(evicted).toEqual(["stale-token"]);
        // The validated config names the host, and only then does the platform hear of the socket.
        expect(result).toMatchObject({
          _tag: "Success",
          success: {
            prepared: { label: "Validated Host", descriptor: { label: "Validated Host" } },
          },
        });
        expect(validated).toEqual([
          RpcSession.sessionSocketUrl("wss://host.example.test/ws"),
        ]);
      }),
    );

    it.effect("fails a descriptor-skipping socket whose config names an unsupported protocol", () =>
      Effect.gen(function* () {
        const { result, validated } = yield* connect({
          prepareConnect: headerConnection,
          session: () =>
            Effect.succeed(sessionFor("Newer Host", ORCHESTRATION_PROTOCOL_VERSION + 1)),
        });

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ConnectionBlockedError", reason: "unsupported" },
        });
        expect(validated).toEqual([]);
      }),
    );

    it.effect(
      "reads the descriptor for the reason when the host answers the upgrade with 426",
      () =>
        Effect.gen(function* () {
          const updateRequired = new ConnectionBlockedError({
            reason: "unsupported",
            detail: "Update T3 Code on Catalog Host to connect.",
            serverUpdateRequired: true,
          });
          const { result } = yield* connect({
            prepareConnect: headerConnection,
            prepare: () => Effect.fail(updateRequired),
            session: () => Effect.fail(refusal(426)),
          });

          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { reason: "unsupported", serverUpdateRequired: true },
          });
        }),
    );
  });
});
