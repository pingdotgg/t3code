import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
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
import { connectionRouteId, entryWithRoutes, mergeLearnedRoutes } from "./routes.ts";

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
      expect(error).toMatchObject({ ...refused, routeId: "ssh-first" });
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
        expected: { ...relay.failure, routeId: "relay" },
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: { ...unreachable.failure, routeId: "unreachable" },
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

        expect(error).toMatchObject(expected);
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

  describe("direct-header bearer handshake diagnosis", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const target = new BearerConnectionTarget({
      environmentId,
      label: "Mac mini",
      connectionId: "bearer-1",
    });
    const entry: ConnectionCatalogEntry = {
      target,
      profile: Option.none(),
      enabled: true,
      alternateRoutes: [],
    };
    const transportFailure = new ConnectionTransientError({
      reason: "transport",
      detail: "Mac mini could not establish a WebSocket connection.",
      hop: "server",
      via: "direct",
    });

    const makeDriverLayer = (input: {
      readonly socketHeaders?: Readonly<Record<string, string>>;
      readonly fetchResponse: () => Promise<Response>;
    }) => {
      const fetchCalls: Array<string> = [];
      const prepared: PreparedConnection = {
        environmentId,
        label: "Mac mini",
        httpBaseUrl: "https://host.example.test",
        socketUrl: "wss://host.example.test/ws",
        ...(input.socketHeaders ? { socketHeaders: input.socketHeaders } : {}),
        httpAuthorization: { _tag: "Bearer", token: "legacy-bearer-token" },
        target,
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () => Effect.succeed(prepared),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  ready: Effect.fail(transportFailure),
                } as unknown as RpcSession.RpcSession),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              rememberCheckedDescriptor: () => Effect.void,
              authorizeDpop: () => Effect.die("unused"),
              authorizeDirectDpop: () => Effect.die("unused"),
              authorizeDirectDpopHttp: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.void,
            }),
            FetchHttpClient.layer.pipe(
              Layer.provide(
                Layer.succeed(FetchHttpClient.Fetch, (url) => {
                  fetchCalls.push(String(url));
                  return input.fetchResponse();
                }),
              ),
            ),
          ),
        ),
      );
      return { layer, fetchCalls };
    };

    it.effect.each([
      { credentialFailureReason: "session_expired", expectedCause: "session_expired" },
      { credentialFailureReason: "session_revoked", expectedCause: "session_revoked" },
    ] as const)(
      "probes /api/auth/websocket-ticket/rpc on direct-header bearer handshake failure ($credentialFailureReason)",
      ({ credentialFailureReason, expectedCause }) =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason,
                    traceId: `trace-${credentialFailureReason}`,
                  },
                  { status: 401 },
                ),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "authentication",
            failureCause: expectedCause,
            hop: "server",
            via: "direct",
            traceId: `trace-${credentialFailureReason}`,
          });
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect(
      "keeps the transport error when the bearer credential is still valid on the probe",
      () =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json({
                  ticket: "still-valid-ticket",
                  expiresAt: "2026-06-06T01:00:00.000Z",
                }),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toMatchObject({ ...transportFailure, routeId: "bearer-1" });
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect("does not probe on transport failure when socketHeaders are absent", () =>
      Effect.gen(function* () {
        const { layer, fetchCalls } = makeDriverLayer({
          fetchResponse: () => Promise.reject(new Error("unexpected probe")),
        });

        const error = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entry, () => Effect.void);
        }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

        expect(error).toMatchObject({ ...transportFailure, routeId: "bearer-1" });
        expect(fetchCalls).toEqual([]);
      }),
    );
  });

  describe("unlinked host with T3 Connect-learned routes", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const relayOnly: ConnectionCatalogEntry = {
      target: new RelayConnectionTarget({ environmentId, label: "Linux box" }),
      profile: Option.none(),
      enabled: true,
    };
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: { target: relayOnly.target, profile: Option.none() },
      reported: [
        { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://100.64.1.2:3773/" },
      ],
      allowInsecure: true,
    })!;
    const lanRoute = learned[0]!;
    const tailscaleRoute = learned[1]!;
    const relayRoute = learned[2]!;
    const reorderedEntry = entryWithRoutes(relayOnly, [tailscaleRoute, lanRoute, relayRoute]);
    const notLinked = new ConnectionBlockedError({
      reason: "permission",
      hop: "relay",
      failureCause: "not_linked",
      detail: "Relay has no active link for this environment.",
    });

    it.effect("tags a not_linked refusal with the preferred found route that was attempted", () =>
      Effect.gen(function* () {
        const error = yield* ConnectionDriver.connectOverRoutes(
          reorderedEntry,
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target._tag === "RelayConnectionTarget" ? "unchecked" : "answered",
            ),
          () => Effect.fail(notLinked),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toMatchObject({
          _tag: "ConnectionBlockedError",
          hop: "relay",
          failureCause: "not_linked",
          routeId: connectionRouteId(tailscaleRoute.target),
        });
      }),
    );

    it.effect(
      "keeps the preferred found route's not_linked refusal even when it answers after the head start",
      () =>
        Effect.gen(function* () {
          const fiber = yield* ConnectionDriver.connectOverRoutes(
            reorderedEntry,
            (route) => {
              if (route.target._tag === "RelayConnectionTarget") {
                return Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
              }
              return route === tailscaleRoute
                ? Effect.sleep("600 millis").pipe(
                    Effect.as<ConnectionDriver.RouteCheck>("answered"),
                  )
                : Effect.sleep("650 millis").pipe(
                    Effect.as<ConnectionDriver.RouteCheck>("answered"),
                  );
            },
            () => Effect.fail(notLinked),
          ).pipe(Effect.scoped, Effect.flip, Effect.forkChild);

          yield* TestClock.adjust("700 millis");

          const exit = fiber.pollUnsafe();
          expect(exit && Exit.isSuccess(exit) ? exit.value : undefined).toMatchObject({
            _tag: "ConnectionBlockedError",
            hop: "relay",
            failureCause: "not_linked",
            routeId: connectionRouteId(tailscaleRoute.target),
          });
        }),
    );

    it.effect(
      "does not let a silent relay-learned LAN route hide an answered Tailscale not_linked refusal",
      () =>
        Effect.gen(function* () {
          const lanTimeout = new ConnectionTransientError({
            reason: "network",
            hop: "server",
            via: "direct",
            detail: "LAN unreachable.",
          });
          const error = yield* ConnectionDriver.connectOverRoutes(
            reorderedEntry,
            (route) => {
              if (route.target._tag === "RelayConnectionTarget") {
                return Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
              }
              return Effect.succeed<ConnectionDriver.RouteCheck>(
                route === tailscaleRoute ? "answered" : "silent",
              );
            },
            (route) => (route === lanRoute ? Effect.fail(lanTimeout) : Effect.fail(notLinked)),
          ).pipe(Effect.scoped, Effect.flip);

          expect(error).toMatchObject({
            _tag: "ConnectionBlockedError",
            hop: "relay",
            failureCause: "not_linked",
            routeId: connectionRouteId(tailscaleRoute.target),
          });
        }),
    );

    it.effect("keeps retrying a silent found route when only the tunnel refused", () =>
      Effect.gen(function* () {
        const tunnelNotEnabled = new ConnectionBlockedError({
          reason: "permission",
          hop: "tunnel",
          failureCause: "tunnel_not_enabled",
          detail: "The host has no T3 Connect tunnel.",
        });
        const lanTimeout = new ConnectionTransientError({
          reason: "network",
          hop: "server",
          via: "direct",
          detail: "LAN unreachable.",
        });
        const error = yield* ConnectionDriver.connectOverRoutes(
          entryWithRoutes(relayOnly, [relayRoute, lanRoute]),
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target._tag === "RelayConnectionTarget" ? "unchecked" : "silent",
            ),
          (route) => Effect.fail(route === lanRoute ? lanTimeout : tunnelNotEnabled),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "network",
          routeId: connectionRouteId(lanRoute.target),
        });
      }),
    );

    it.effect(
      "still retries an independent paired route when a relay-learned route fails not_linked",
      () =>
        Effect.gen(function* () {
          const pairedLan: ConnectionRoute = {
            target: new BearerConnectionTarget({
              environmentId,
              label: "Linux box",
              connectionId: "paired-lan",
            }),
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: "paired-lan",
                environmentId,
                label: "Linux box",
                httpBaseUrl: "http://192.168.1.10:3773/",
                wsBaseUrl: "ws://192.168.1.10:3773/",
              }),
            ),
          };
          const pairedTimeout = new ConnectionTransientError({
            reason: "network",
            hop: "server",
            via: "direct",
            detail: "Paired LAN unreachable.",
          });
          const error = yield* ConnectionDriver.connectOverRoutes(
            entryWithRoutes(relayOnly, [tailscaleRoute, pairedLan, relayRoute]),
            (route) => {
              if (route.target._tag === "RelayConnectionTarget") {
                return Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
              }
              return Effect.succeed<ConnectionDriver.RouteCheck>(
                route === tailscaleRoute ? "answered" : "silent",
              );
            },
            (route) => (route === pairedLan ? Effect.fail(pairedTimeout) : Effect.fail(notLinked)),
          ).pipe(Effect.scoped, Effect.flip);

          expect(error).toMatchObject({
            _tag: "ConnectionTransientError",
            reason: "network",
            routeId: "paired-lan",
          });
        }),
    );
  });
});
