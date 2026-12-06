import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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

  describe("early-dial and upgrade-header safety", () => {
    const environment = {
      environmentId: EnvironmentId.make("environment-1"),
      label: "Catalog Host",
    };
    const preferred = new BearerConnectionTarget({ ...environment, connectionId: "lan" });
    const remembered = new BearerConnectionTarget({ ...environment, connectionId: "tailnet" });

    // A driver whose resolver, socket factory, and authorization are test doubles.
    const makeDriver = (layers: {
      readonly resolver: Layer.Layer<ConnectionResolver.ConnectionResolver>;
      readonly sessions: Layer.Layer<RpcSession.RpcSessionFactory>;
      readonly authorization?: Layer.Layer<RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization>;
      readonly validated?: Array<string>;
      readonly httpClient?: HttpClient.HttpClient;
    }) => {
      const validated = layers.validated;
      return ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            layers.resolver,
            layers.sessions,
            layers.authorization ??
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                rememberCheckedDescriptor: () => Effect.void,
                renewDpopBeforeExpiry: () => Effect.never,
              }),
            validated === undefined
              ? Layer.empty
              : Layer.succeed(RpcSession.HeaderSocketValidated, ({ socketUrl }) =>
                  Effect.sync(() => {
                    validated.push(socketUrl);
                  }),
                ),
            layers.httpClient === undefined
              ? FetchHttpClient.layer
              : Layer.succeed(HttpClient.HttpClient, layers.httpClient),
          ),
        ),
      );
    };

    // A descriptor-skipping header connection, as key-bound DPoP prepares it.
    const headerResolver = (httpBaseUrl = "https://host.example.test") =>
      Layer.mock(ConnectionResolver.ConnectionResolver)({
        prepareConnect: (entry) =>
          Effect.succeed({
            prepared: {
              environmentId: entry.target.environmentId,
              label: entry.target.label,
              httpBaseUrl,
              socketUrl: `${httpBaseUrl.replace("https://", "wss://").replace(/\/$/, "")}/ws`,
              socketHeaders: { authorization: "DPoP token", dpop: "proof" },
              httpAuthorization: {
                _tag: "Dpop" as const,
                accessToken: "token",
                expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              },
              target: entry.target,
            },
            skipDescriptor: true,
          }),
      });

    const sessionFor = (
      environmentId: EnvironmentId,
      label = "Validated Host",
      orchestrationProtocolVersion = ORCHESTRATION_PROTOCOL_VERSION,
    ) =>
      ({
        initialConfig: Effect.succeed({
          environment: { environmentId, label, orchestrationProtocolVersion },
        }),
        ready: Effect.void,
        closed: Effect.never,
      }) as unknown as RpcSession.RpcSession;

    it.effect.each(["responsive", "saved"] as const)(
      "does not let a hanging early dial block an answered route (%s mode)",
      (routeOrder) =>
        Effect.gen(function* () {
          const preferredConnection = {
            prepared: { target: preferred } as PreparedConnection,
            session: { closed: Effect.never } as unknown as RpcSession.RpcSession,
          };
          const fiber = yield* ConnectionDriver.connectOverRoutes(
            {
              target: preferred,
              profile: Option.none(),
              enabled: true,
              alternateRoutes: [{ target: remembered, profile: Option.none() }],
            },
            (route) =>
              route.target === preferred
                ? Effect.sleep("200 millis").pipe(
                    Effect.as<ConnectionDriver.RouteCheck>("answered"),
                  )
                : Effect.never,
            (route) =>
              route.target === remembered ? Effect.never : Effect.succeed(preferredConnection),
            { earlyRouteId: "tailnet" },
          ).pipe(
            Effect.provideService(ConnectionDriver.ConnectionRouteOrder, routeOrder),
            Effect.scoped,
            Effect.forkChild,
          );

          yield* TestClock.adjust("200 millis");
          const lease = yield* Fiber.join(fiber);
          expect(lease.prepared.target).toBe(preferred);
        }),
    );

    it.effect(
      "never adopts an early-dialed session that closed while waiting for preferred routes",
      () =>
        Effect.gen(function* () {
          const earlyClosed = yield* Deferred.make<never, ConnectionTransientError>();
          const earlySession = {
            closed: Deferred.await(earlyClosed),
          } as unknown as RpcSession.RpcSession;
          const freshSession = {
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;
          let rememberedDials = 0;

          const fiber = yield* ConnectionDriver.connectOverRoutes(
            {
              target: preferred,
              profile: Option.none(),
              enabled: true,
              alternateRoutes: [{ target: remembered, profile: Option.none() }],
            },
            (route) =>
              route.target === preferred
                ? Effect.sleep("400 millis").pipe(Effect.as<ConnectionDriver.RouteCheck>("silent"))
                : Effect.succeed<ConnectionDriver.RouteCheck>("answered"),
            (route) => {
              if (route.target !== remembered) {
                return Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "LAN silent." }),
                );
              }
              rememberedDials += 1;
              return Effect.succeed({
                prepared: { target: remembered } as PreparedConnection,
                session: rememberedDials === 1 ? earlySession : freshSession,
              });
            },
            { earlyRouteId: "tailnet" },
          ).pipe(Effect.scoped, Effect.forkChild);

          yield* TestClock.adjust("100 millis");
          yield* Deferred.fail(
            earlyClosed,
            new ConnectionTransientError({ reason: "transport", detail: "Early socket dropped." }),
          );
          yield* TestClock.adjust("400 millis");
          const lease = yield* Fiber.join(fiber);
          expect(rememberedDials).toBe(2);
          expect(lease.session).toBe(freshSession);
        }),
    );

    it.effect("retries with a ticket when a header upgrade is refused with 401", () =>
      Effect.gen(function* () {
        const refusedHosts: Array<readonly [string, boolean]> = [];
        const refusedSet = new Set<string>();
        const validated: Array<string> = [];
        let connectCalls = 0;

        const driver = yield* makeDriver({
          resolver: Layer.mock(ConnectionResolver.ConnectionResolver)({
            prepareConnect: (entry) =>
              Effect.sync(() => {
                const httpBaseUrl = "https://host.example.test";
                const refused = refusedSet.has(httpBaseUrl);
                return {
                  prepared: {
                    environmentId: entry.target.environmentId,
                    label: entry.target.label,
                    httpBaseUrl,
                    socketUrl: refused
                      ? "wss://host.example.test/ws?wsTicket=ticket-1"
                      : "wss://host.example.test/ws",
                    ...(refused ? {} : { socketHeaders: { authorization: "Bearer same-token" } }),
                    httpAuthorization: { _tag: "Bearer" as const, token: "same-token" },
                    target: entry.target,
                  },
                  skipDescriptor: !refused,
                };
              }),
          }),
          sessions: Layer.mock(RpcSession.RpcSessionFactory)({
            connect: (prepared) => {
              connectCalls += 1;
              return prepared.socketHeaders !== undefined
                ? Effect.fail(
                    new ConnectionTransientError({
                      reason: "transport",
                      detail: "Upgrade refused",
                      httpStatus: 401,
                    }),
                  )
                : Effect.succeed(sessionFor(prepared.environmentId));
            },
          }),
          authorization: Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
            setUpgradeHeadersRefused: (url, refused) =>
              Effect.sync(() => {
                refusedHosts.push([url, refused]);
                if (refused) refusedSet.add(url);
                else refusedSet.delete(url);
              }),
          }),
          validated,
        });

        const lease = yield* driver
          .connect(
            { target: sshTarget("ssh-only"), profile: Option.none(), enabled: true },
            () => Effect.void,
          )
          .pipe(Effect.scoped);

        expect(connectCalls).toBe(2);
        expect(lease.prepared.socketUrl).toContain("wsTicket=ticket-1");
        expect(refusedHosts).toEqual([["https://host.example.test", true]]);
        expect(validated).toEqual([]);
      }),
    );

    it.effect("evicts a stale cached relay token and retries once on failure", () =>
      Effect.gen(function* () {
        const evicted: Array<readonly [string, string]> = [];
        let prepareConnectCalls = 0;
        const relay = new RelayConnectionTarget(environment);

        const driver = yield* makeDriver({
          resolver: Layer.mock(ConnectionResolver.ConnectionResolver)({
            prepareConnect: (entry) =>
              Effect.sync(() => {
                prepareConnectCalls += 1;
                const token = prepareConnectCalls === 1 ? "stale-token" : "fresh-token";
                return {
                  prepared: {
                    environmentId: entry.target.environmentId,
                    label: entry.target.label,
                    httpBaseUrl: "https://relay.example.test",
                    socketUrl: "wss://relay.example.test/ws",
                    socketHeaders: { authorization: `DPoP ${token}` },
                    httpAuthorization: {
                      _tag: "Dpop" as const,
                      accessToken: token,
                      expiresAtEpochMs: 10_000_000,
                    },
                    fromCachedRelayToken: prepareConnectCalls === 1,
                    target: entry.target,
                  },
                  skipDescriptor: true,
                };
              }),
          }),
          sessions: Layer.mock(RpcSession.RpcSessionFactory)({
            connect: (prepared) =>
              prepared.fromCachedRelayToken
                ? Effect.fail(
                    new ConnectionTransientError({
                      reason: "transport",
                      detail: "Dead tunnel URL",
                    }),
                  )
                : Effect.succeed(sessionFor(prepared.environmentId, "Fresh Relay Host")),
          }),
          authorization: Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
            evictCachedDpopToken: (environmentId, token) =>
              Effect.sync(() => {
                evicted.push([environmentId, token]);
              }),
          }),
        });

        const lease = yield* driver
          .connect({ target: relay, profile: Option.none(), enabled: true }, () => Effect.void)
          .pipe(Effect.scoped);

        expect(prepareConnectCalls).toBe(2);
        expect(evicted).toEqual([[environment.environmentId, "stale-token"]]);
        // The label comes from the validated ServerConfig, never the stale token's label.
        expect(lease.prepared.label).toBe("Fresh Relay Host");
      }),
    );

    it.effect.each([
      {
        label: "another environment",
        session: sessionFor(EnvironmentId.make("environment-other")),
        reason: "configuration",
      },
      {
        label: "an unsupported protocol",
        session: sessionFor(
          environment.environmentId,
          "Outdated Host",
          ORCHESTRATION_PROTOCOL_VERSION + 99,
        ),
        reason: "unsupported",
      },
    ])(
      "rejects a descriptor-skipping session whose initialConfig names $label",
      ({ session, reason }) =>
        Effect.gen(function* () {
          const driver = yield* makeDriver({
            resolver: headerResolver(),
            sessions: Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () => Effect.succeed(session),
            }),
          });

          const error = yield* driver
            .connect(
              { target: sshTarget("ssh-skip"), profile: Option.none(), enabled: true },
              () => Effect.void,
            )
            .pipe(Effect.scoped, Effect.flip);

          expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason });
        }),
    );

    it.effect("reports a server update when a header upgrade fails with HTTP 426", () =>
      Effect.gen(function* () {
        let descriptorFetches = 0;
        const httpClient = HttpClient.make((request) => {
          if (!request.url.includes("/.well-known/t3/environment")) return Effect.never;
          descriptorFetches += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                environmentId: environment.environmentId,
                label: "Outdated Host",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "0.0.45",
                orchestrationProtocolVersion: 1,
                capabilities: { repositoryIdentity: true, serverSelfUpdate: "respawn" },
              }),
            ),
          );
        });
        const driver = yield* makeDriver({
          resolver: headerResolver("https://outdated.example.test/"),
          sessions: Layer.mock(RpcSession.RpcSessionFactory)({
            connect: () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "transport",
                  detail: "HTTP 426 Upgrade Required",
                  httpStatus: 426,
                }),
              ),
          }),
          httpClient,
        });

        const failure = yield* driver
          .connect(
            {
              target: new RelayConnectionTarget(environment),
              profile: Option.none(),
              enabled: true,
            },
            () => Effect.void,
          )
          .pipe(Effect.scoped, Effect.flip);

        expect(descriptorFetches).toBe(1);
        expect(failure).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "unsupported",
          serverUpdateRequired: true,
        });
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "remembers a header socket only after commitValidatedLease on speculative dials",
      () =>
        Effect.gen(function* () {
          const validated: Array<string> = [];
          const driver = yield* makeDriver({
            resolver: headerResolver("https://relay.example.test/"),
            sessions: Layer.mock(RpcSession.RpcSessionFactory)({
              connect: (prepared) => Effect.succeed(sessionFor(prepared.environmentId)),
            }),
            validated,
            httpClient: HttpClient.make(() => Effect.never),
          });

          const lease = yield* driver
            .connect(
              {
                target: new RelayConnectionTarget(environment),
                profile: Option.none(),
                enabled: true,
              },
              () => Effect.void,
              { speculative: true },
            )
            .pipe(Effect.scoped);
          expect(validated).toEqual([]);

          yield* driver.commitValidatedLease?.(lease) ?? Effect.void;
          expect(validated).toEqual([RpcSession.sessionSocketUrl(lease.prepared.socketUrl)]);
        }),
    );
  });
});
