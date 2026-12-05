import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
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
  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepareConnect: (entry) =>
                Effect.succeed({
                  prepared: {
                    environmentId: entry.target.environmentId,
                    label: entry.target.label,
                    httpBaseUrl: "http://127.0.0.1:1",
                    socketUrl: "ws://127.0.0.1:1/ws",
                    httpAuthorization: null,
                    target: entry.target,
                  } satisfies PreparedConnection,
                  skipDescriptor: false,
                }),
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
    const unlinkedRelay = {
      ...relay,
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "relay",
        failureCause: "not_linked",
        detail: "The host is not linked to T3 Connect.",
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
    const refused = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "refused" }),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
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
      {
        name: "allows retries when the relay refuses for another reason",
        primary: unreachable,
        alternates: [unlinkedRelay],
        expected: unreachable.failure,
      },
      {
        name: "keeps a direct route's host refusal when a second direct route is unreachable",
        primary: refused,
        alternates: [unreachable, relay],
        expected: refused.failure,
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

    it.effect(
      "retries with ticket on 401 upgrade header refusal and caches host refusal only on same-credential success",
      () =>
        Effect.gen(function* () {
          const refusedHosts: Array<readonly [string, boolean]> = [];
          const refusedSet = new Set<string>();
          const validatedHosts: Array<string> = [];
          let connectCalls = 0;

          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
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
                          ...(refused
                            ? {}
                            : { socketHeaders: { authorization: "Bearer same-token" } }),
                          httpAuthorization: { _tag: "Bearer" as const, token: "same-token" },
                          target: entry.target,
                        },
                        skipDescriptor: !refused,
                      };
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: (prepared) => {
                    connectCalls += 1;
                    if (prepared.socketHeaders !== undefined) {
                      return Effect.fail(
                        new ConnectionTransientError({
                          reason: "transport",
                          detail: "Upgrade refused",
                          httpStatus: 401,
                        }),
                      );
                    }
                    return Effect.succeed({
                      initialConfig: Effect.succeed({
                        environment: {
                          environmentId: prepared.environmentId,
                          label: "Validated Host",
                          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                        },
                      }),
                      ready: Effect.void,
                      closed: Effect.never,
                    } as unknown as RpcSession.RpcSession);
                  },
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  setUpgradeHeadersRefused: (url, refused) =>
                    Effect.sync(() => {
                      refusedHosts.push([url, refused]);
                      if (refused) refusedSet.add(url);
                      else refusedSet.delete(url);
                    }),
                }),
                Layer.succeed(RpcSession.HeaderSocketValidated, ({ socketUrl }) =>
                  Effect.sync(() => {
                    validatedHosts.push(socketUrl);
                  }),
                ),
                FetchHttpClient.layer,
              ),
            ),
          );

          const singleEntry: ConnectionCatalogEntry = {
            target: sshTarget("ssh-only"),
            profile: Option.none(),
            enabled: true,
          };
          const lease = yield* driver.connect(singleEntry, () => Effect.void).pipe(Effect.scoped);

          expect(connectCalls).toBe(2);
          expect(lease.prepared.socketUrl).toContain("wsTicket=ticket-1");
          expect(refusedHosts).toEqual([["https://host.example.test", true]]);
          expect(validatedHosts).toEqual([]);
        }),
    );

    it.effect(
      "notifies HeaderSocketValidated only for the winning route, not an abandoned early dial",
      () =>
        Effect.gen(function* () {
          const validatedHosts: Array<string> = [];
          const winner = new SshConnectionTarget({ ...environment, connectionId: "ssh-winner" });
          const earlyLoser = new SshConnectionTarget({ ...environment, connectionId: "ssh-early" });

          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepareConnect: (entry) => {
                    const isWinner = entry.target === winner;
                    return Effect.succeed({
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: isWinner
                          ? "https://winner.example.test"
                          : "https://early-loser.example.test",
                        socketUrl: isWinner
                          ? "wss://winner.example.test/ws"
                          : "wss://early-loser.example.test/ws",
                        socketHeaders: { authorization: "Bearer token" },
                        httpAuthorization: { _tag: "Bearer" as const, token: "token" },
                        target: entry.target,
                      },
                      skipDescriptor: true,
                    });
                  },
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: (prepared) =>
                    Effect.succeed({
                      initialConfig: Effect.succeed({
                        environment: {
                          environmentId: prepared.environmentId,
                          label: prepared.label,
                          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                        },
                      }),
                      ready: Effect.void,
                      closed: Effect.never,
                    } as unknown as RpcSession.RpcSession),
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
                Layer.succeed(RpcSession.HeaderSocketValidated, ({ socketUrl }) =>
                  Effect.sync(() => {
                    validatedHosts.push(socketUrl);
                  }),
                ),
                FetchHttpClient.layer,
              ),
            ),
          );

          const lease = yield* driver
            .connect(
              {
                target: winner,
                profile: Option.none(),
                enabled: true,
                alternateRoutes: [{ target: earlyLoser, profile: Option.none() }],
              },
              () => Effect.void,
              { lastRouteId: "ssh-early" },
            )
            .pipe(Effect.scoped);

          expect(lease.prepared.target).toBe(winner);
          expect(validatedHosts).toEqual(["wss://winner.example.test/ws?frameParts=1"]);
        }),
    );

    it.effect("evicts a stale cached relay token and retries once on failure", () =>
      Effect.gen(function* () {
        const evicted: Array<readonly [string, string]> = [];
        let prepareConnectCalls = 0;
        const relay = new RelayConnectionTarget(environment);

        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ConnectionResolver.ConnectionResolver)({
                prepareConnect: (entry) =>
                  Effect.sync(() => {
                    prepareConnectCalls += 1;
                    return {
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: "https://relay.example.test",
                        socketUrl: "wss://relay.example.test/ws",
                        socketHeaders: {
                          authorization:
                            prepareConnectCalls === 1 ? "DPoP stale-token" : "DPoP fresh-token",
                        },
                        httpAuthorization: {
                          _tag: "Dpop" as const,
                          accessToken: prepareConnectCalls === 1 ? "stale-token" : "fresh-token",
                          expiresAtEpochMs: 10_000_000,
                        },
                        fromCachedRelayToken: prepareConnectCalls === 1,
                        target: entry.target,
                      },
                      skipDescriptor: true,
                    };
                  }),
              }),
              Layer.mock(RpcSession.RpcSessionFactory)({
                connect: (prepared) =>
                  prepared.fromCachedRelayToken
                    ? Effect.fail(
                        new ConnectionTransientError({
                          reason: "transport",
                          detail: "Dead tunnel URL",
                        }),
                      )
                    : Effect.succeed({
                        initialConfig: Effect.succeed({
                          environment: {
                            environmentId: prepared.environmentId,
                            label: "Fresh Relay Host",
                            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                          },
                        }),
                        ready: Effect.void,
                        closed: Effect.never,
                      } as unknown as RpcSession.RpcSession),
              }),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                evictCachedDpopToken: (environmentId, token) =>
                  Effect.sync(() => {
                    evicted.push([environmentId, token]);
                  }),
              }),
              FetchHttpClient.layer,
            ),
          ),
        );

        const lease = yield* driver
          .connect({ target: relay, profile: Option.none(), enabled: true }, () => Effect.void)
          .pipe(Effect.scoped);

        expect(prepareConnectCalls).toBe(2);
        expect(evicted).toEqual([[environment.environmentId, "stale-token"]]);
        // Label is refreshed from validated ServerConfig, never stale catalog/token label.
        expect(lease.prepared.label).toBe("Fresh Relay Host");
      }),
    );

    it.effect(
      "validates protocol compatibility on skipDescriptor sessions and publishes openingSession immediately",
      () =>
        Effect.gen(function* () {
          const openingSessions: Array<RpcSession.RpcSession | undefined> = [];
          const session = {
            initialConfig: Effect.succeed({
              environment: {
                environmentId: environment.environmentId,
                label: "Outdated Host",
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 99,
              },
            }),
            ready: Effect.void,
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;

          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepareConnect: (entry) =>
                    Effect.succeed({
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: "https://host.example.test",
                        socketUrl: "wss://host.example.test/ws",
                        socketHeaders: { authorization: "Bearer token" },
                        httpAuthorization: { _tag: "Bearer", token: "token" },
                        target: entry.target,
                      },
                      skipDescriptor: true,
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: () => Effect.succeed(session),
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
                FetchHttpClient.layer,
              ),
            ),
          );

          const error = yield* driver
            .connect(
              { target: sshTarget("ssh-proto"), profile: Option.none(), enabled: true },
              (progress) =>
                Effect.sync(() => {
                  if (progress.stage === "synchronizing") openingSessions.push(progress.session);
                }),
            )
            .pipe(Effect.scoped, Effect.flip);

          expect(openingSessions).toEqual([session]);
          expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "unsupported" });
        }),
    );

    it.effect(
      "rejects a skipDescriptor session whose initialConfig belongs to a different environment",
      () =>
        Effect.gen(function* () {
          const session = {
            initialConfig: Effect.succeed({
              environment: {
                environmentId: EnvironmentId.make("environment-other"),
                label: "Wrong Host",
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              },
            }),
            ready: Effect.void,
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;

          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepareConnect: (entry) =>
                    Effect.succeed({
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: "https://host.example.test",
                        socketUrl: "wss://host.example.test/ws",
                        socketHeaders: { authorization: "Bearer token" },
                        httpAuthorization: { _tag: "Bearer", token: "token" },
                        target: entry.target,
                      },
                      skipDescriptor: true,
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: () => Effect.succeed(session),
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
                FetchHttpClient.layer,
              ),
            ),
          );

          const error = yield* driver
            .connect(
              { target: sshTarget("ssh-mismatch"), profile: Option.none(), enabled: true },
              () => Effect.void,
            )
            .pipe(Effect.scoped, Effect.flip);

          expect(error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "configuration",
          });
          expect(error.message).toContain("This address now");
        }),
    );

    it.effect(
      "aborts checkHost early when a shorter timeoutMs is provided to evict stale keep-alive sockets",
      () =>
        Effect.gen(function* () {
          let calls = 0;
          let abortedFirst = false;
          const client = HttpClient.make((request) => {
            calls += 1;
            const call = calls;
            if (call === 1) {
              return Effect.never.pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    abortedFirst = true;
                  }),
                ),
              );
            }
            return Effect.sleep("50 millis").pipe(
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    environmentId: environment.environmentId,
                    label: "Host",
                    platform: { os: "linux", arch: "x64" },
                    serverVersion: "0.0.0-test",
                    capabilities: { repositoryIdentity: true },
                  }),
                ),
              ),
            );
          });
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({}),
                Layer.mock(RpcSession.RpcSessionFactory)({}),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  rememberCheckedDescriptor: () => Effect.void,
                }),
                Layer.succeed(HttpClient.HttpClient, client),
              ),
            ),
          );
          const prepared: PreparedConnection = {
            environmentId: environment.environmentId,
            label: "Host",
            httpBaseUrl: "https://host.example.test",
            socketUrl: "wss://host.example.test/ws",
            httpAuthorization: null,
            target: preferred,
          };

          const firstFiber = yield* driver
            .checkHost(prepared, { timeoutMs: 500 })
            .pipe(Effect.forkChild);
          yield* TestClock.adjust("499 millis");
          expect(firstFiber.pollUnsafe()).toBeUndefined();
          expect(abortedFirst).toBe(false);

          yield* TestClock.adjust("1 millis");
          expect(yield* Fiber.join(firstFiber)).toBe("silent");
          expect(abortedFirst).toBe(true);

          const secondFiber = yield* driver.checkHost(prepared).pipe(Effect.forkChild);
          yield* TestClock.adjust("50 millis");
          expect(yield* Fiber.join(secondFiber)).toBe("answered");
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "aborts a hung first descriptor check at 500ms and succeeds immediately on Attempt #2 without waiting 2500ms",
      () =>
        Effect.gen(function* () {
          let plainCalls = 0;
          let abortedFirst = false;
          const remembered: Array<readonly [string, boolean, boolean]> = [];
          const plainHttpUrl = "http://100.117.251.64:3773/";
          const client = HttpClient.make((request) => {
            if (!request.url.startsWith(plainHttpUrl)) {
              return Effect.never;
            }
            plainCalls += 1;
            if (plainCalls === 1) {
              return Effect.never.pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    abortedFirst = true;
                  }),
                ),
              );
            }
            return Effect.sleep("50 millis").pipe(
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    environmentId: environment.environmentId,
                    label: "Android Plain HTTP Host",
                    platform: { os: "linux", arch: "x64" },
                    serverVersion: "0.0.0-test",
                    capabilities: { repositoryIdentity: true },
                  }),
                ),
              ),
            );
          });
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepareConnect: (entry) =>
                    Effect.succeed({
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: plainHttpUrl,
                        socketUrl: "ws://100.117.251.64:3773/ws",
                        httpAuthorization: null,
                        target: entry.target,
                      },
                      skipDescriptor: false,
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: (prepared) =>
                    Effect.succeed({
                      initialConfig: Effect.succeed({
                        environment: {
                          environmentId: prepared.environmentId,
                          label: "Android Plain HTTP Host",
                          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                        },
                      }),
                      ready: Effect.void,
                      closed: Effect.never,
                    } as unknown as RpcSession.RpcSession),
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  rememberCheckedDescriptor: (url, descriptor, keepsItsHost) =>
                    Effect.sync(() => {
                      remembered.push([url, Option.isSome(descriptor), keepsItsHost]);
                    }),
                }),
                Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
                Layer.succeed(HttpClient.HttpClient, client),
              ),
            ),
          );

          const plainRoute = {
            target: new BearerConnectionTarget({
              ...environment,
              connectionId: "android-plain-http",
            }),
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: "android-plain-http",
                environmentId: environment.environmentId,
                label: environment.label,
                httpBaseUrl: plainHttpUrl,
                wsBaseUrl: "ws://100.117.251.64:3773/",
              }),
            ),
          };
          const deadAlternate = {
            target: new BearerConnectionTarget({
              ...environment,
              connectionId: "dead-lan",
            }),
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: "dead-lan",
                environmentId: environment.environmentId,
                label: environment.label,
                httpBaseUrl: "http://192.168.1.99:3773/",
                wsBaseUrl: "ws://192.168.1.99:3773/",
              }),
            ),
          };
          const fiber = yield* driver
            .connect(
              {
                target: plainRoute.target,
                profile: plainRoute.profile,
                enabled: true,
                alternateRoutes: [deadAlternate],
              },
              () => Effect.void,
            )
            .pipe(Effect.scoped, Effect.forkChild);

          yield* TestClock.adjust("499 millis");
          expect(abortedFirst).toBe(false);
          expect(fiber.pollUnsafe()).toBeUndefined();

          // At 500ms Attempt #1 aborts (evicting dead keep-alive); Attempt #2 answers at 550ms.
          yield* TestClock.adjust("51 millis");
          const lease = yield* Fiber.join(fiber);
          expect(abortedFirst).toBe(true);
          expect(plainCalls).toBe(2);
          expect(lease.prepared.target).toBe(plainRoute.target);
          // Plain non-loopback http: always reports keepsItsHost = false so it is never cached.
          expect(remembered).toContainEqual([plainHttpUrl, true, false]);
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "dials a remembered index-0 route immediately without checkRoute and streams progress live",
      () =>
        Effect.gen(function* () {
          const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
          const primary = new BearerConnectionTarget({ ...environment, connectionId: "primary" });
          const alternate = new BearerConnectionTarget({
            ...environment,
            connectionId: "alternate",
          });
          const primarySession = { closed: Effect.never } as unknown as RpcSession.RpcSession;
          const primaryConnection = {
            prepared: { target: primary } as PreparedConnection,
            session: primarySession,
          };
          const releaseDial = yield* Deferred.make<void>();
          const checked: Array<string> = [];
          const stages: Array<string> = [];

          const fiber = yield* ConnectionDriver.connectOverRoutes(
            {
              target: primary,
              profile: Option.none(),
              enabled: true,
              alternateRoutes: [{ target: alternate, profile: Option.none() }],
            },
            (route) =>
              Effect.sync(() => {
                checked.push(route.target === primary ? "primary" : "alternate");
                return "answered" as const;
              }),
            (route, reportProgress) =>
              Effect.gen(function* () {
                expect(route.target).toBe(primary);
                yield* reportProgress({
                  stage: "synchronizing",
                  prepared: primaryConnection.prepared,
                  session: primarySession,
                });
                yield* Deferred.await(releaseDial);
                return primaryConnection;
              }),
            {
              earlyRouteId: "primary",
              reportProgress: (progress) =>
                Effect.sync(() => {
                  stages.push(progress.stage);
                }),
            },
          ).pipe(Effect.scoped, Effect.forkChild({ startImmediately: true }));

          // Index-0 early dial publishes synchronizing immediately without waiting on checkRoute(primary).
          expect(checked).toEqual(["alternate"]);
          expect(stages).toEqual(["synchronizing"]);

          yield* Deferred.succeed(releaseDial, undefined);
          const lease = yield* Fiber.join(fiber);
          expect(lease.prepared.target).toBe(primary);
        }),
    );

    it.effect(
      "pauses index-0 early progress and falls back to an answered alternate when headStart expires",
      () =>
        Effect.gen(function* () {
          const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
          const slowPrimary = new BearerConnectionTarget({
            ...environment,
            connectionId: "slow-primary",
          });
          const fastAlternate = new BearerConnectionTarget({
            ...environment,
            connectionId: "fast-alternate",
          });
          const alternateConnection = {
            prepared: { target: fastAlternate } as PreparedConnection,
            session: { closed: Effect.never } as unknown as RpcSession.RpcSession,
          };
          const latePrimaryProgress = yield* Deferred.make<void>();
          const stages: Array<string> = [];

          const fiber = yield* ConnectionDriver.connectOverRoutes(
            {
              target: slowPrimary,
              profile: Option.none(),
              enabled: true,
              alternateRoutes: [{ target: fastAlternate, profile: Option.none() }],
            },
            () => Effect.succeed<ConnectionDriver.RouteCheck>("answered"),
            (route, reportProgress) =>
              route.target === slowPrimary
                ? Effect.gen(function* () {
                    yield* reportProgress({ stage: "preparing" });
                    yield* Deferred.await(latePrimaryProgress);
                    yield* reportProgress({
                      stage: "opening",
                      prepared: { target: slowPrimary } as PreparedConnection,
                    });
                    return yield* Effect.never;
                  })
                : Effect.gen(function* () {
                    yield* Deferred.succeed(latePrimaryProgress, undefined);
                    yield* Effect.yieldNow;
                    yield* reportProgress({
                      stage: "synchronizing",
                      prepared: alternateConnection.prepared,
                      session: alternateConnection.session,
                    });
                    return alternateConnection;
                  }),
            {
              earlyRouteId: "slow-primary",
              reportProgress: (progress) =>
                Effect.sync(() => {
                  stages.push(progress.stage);
                }),
            },
          ).pipe(Effect.scoped, Effect.forkChild);

          yield* TestClock.adjust("500 millis");
          const lease = yield* Fiber.join(fiber);
          expect(lease.prepared.target).toBe(fastAlternate);
          // Late "opening" from the paused slow-primary must not overwrite fast-alternate progress.
          expect(stages).toEqual(["preparing", "synchronizing"]);
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "returns an alternate winning route immediately without blocking on slow early-dial teardown",
      () =>
        Effect.gen(function* () {
          const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
          const slowPrimary = new BearerConnectionTarget({
            ...environment,
            connectionId: "slow-primary",
          });
          const fastAlternate = new BearerConnectionTarget({
            ...environment,
            connectionId: "fast-alternate",
          });
          const alternateConnection = {
            prepared: { target: fastAlternate } as PreparedConnection,
            session: { closed: Effect.never } as unknown as RpcSession.RpcSession,
          };
          let primaryInterrupted = false;
          let primaryFinalizerDone = false;
          let primaryScopeClosed = false;

          const leaseScope = yield* Scope.make();
          const fiber = yield* ConnectionDriver.connectOverRoutes(
            {
              target: slowPrimary,
              profile: Option.none(),
              enabled: true,
              alternateRoutes: [{ target: fastAlternate, profile: Option.none() }],
            },
            () => Effect.succeed<ConnectionDriver.RouteCheck>("answered"),
            (route) =>
              route.target === slowPrimary
                ? Effect.gen(function* () {
                    yield* Effect.addFinalizer(() =>
                      Effect.sync(() => {
                        primaryScopeClosed = true;
                      }),
                    );
                    return yield* Effect.never.pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() => {
                          primaryInterrupted = true;
                        }).pipe(
                          Effect.andThen(Effect.sleep("1 seconds")),
                          Effect.andThen(
                            Effect.sync(() => {
                              primaryFinalizerDone = true;
                            }),
                          ),
                        ),
                      ),
                    );
                  })
                : Effect.succeed(alternateConnection),
            { earlyRouteId: "slow-primary" },
          ).pipe(Scope.provide(leaseScope), Effect.forkChild);

          yield* TestClock.adjust("500 millis");
          const lease = yield* Fiber.join(fiber);
          expect(lease.prepared.target).toBe(fastAlternate);
          expect(primaryInterrupted).toBe(true);
          expect(primaryFinalizerDone).toBe(false);
          expect(primaryScopeClosed).toBe(false);

          yield* TestClock.adjust("1 seconds");
          expect(primaryFinalizerDone).toBe(true);
          expect(primaryScopeClosed).toBe(true);

          yield* Scope.close(leaseScope, Exit.void);
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "keeps the full 2500ms first descriptor timeout on web/desktop (upgrade headers disabled)",
      () =>
        Effect.gen(function* () {
          let plainCalls = 0;
          let abortedFirst = false;
          const slowUrl = "https://slow-web.example.test/";
          const client = HttpClient.make((request) => {
            if (!request.url.startsWith(slowUrl)) {
              return Effect.never;
            }
            plainCalls += 1;
            return Effect.sleep("900 millis").pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  abortedFirst = true;
                }),
              ),
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    environmentId: environment.environmentId,
                    label: "Slow Web Host",
                    platform: { os: "linux", arch: "x64" },
                    serverVersion: "0.0.0-test",
                    capabilities: { repositoryIdentity: true },
                  }),
                ),
              ),
            );
          });
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepareConnect: (entry) =>
                    Effect.succeed({
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: slowUrl,
                        socketUrl: "wss://slow-web.example.test/ws",
                        httpAuthorization: null,
                        target: entry.target,
                      },
                      skipDescriptor: false,
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: (prepared) =>
                    Effect.succeed({
                      initialConfig: Effect.succeed({
                        environment: {
                          environmentId: prepared.environmentId,
                          label: "Slow Web Host",
                          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                        },
                      }),
                      ready: Effect.void,
                      closed: Effect.never,
                    } as unknown as RpcSession.RpcSession),
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  rememberCheckedDescriptor: () => Effect.void,
                }),
                Layer.succeed(HttpClient.HttpClient, client),
              ),
            ),
          );

          const slowRoute = {
            target: new BearerConnectionTarget({ ...environment, connectionId: "slow-web" }),
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: "slow-web",
                environmentId: environment.environmentId,
                label: environment.label,
                httpBaseUrl: slowUrl,
                wsBaseUrl: "wss://slow-web.example.test/",
              }),
            ),
          };
          const deadAlternate = {
            target: new BearerConnectionTarget({ ...environment, connectionId: "dead-alt" }),
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: "dead-alt",
                environmentId: environment.environmentId,
                label: environment.label,
                httpBaseUrl: "http://192.168.1.99:3773/",
                wsBaseUrl: "ws://192.168.1.99:3773/",
              }),
            ),
          };
          const fiber = yield* driver
            .connect(
              {
                target: slowRoute.target,
                profile: slowRoute.profile,
                enabled: true,
                alternateRoutes: [deadAlternate],
              },
              () => Effect.void,
            )
            .pipe(Effect.scoped, Effect.forkChild);

          yield* TestClock.adjust("900 millis");
          const lease = yield* Fiber.join(fiber);
          expect(abortedFirst).toBe(false);
          expect(plainCalls).toBe(1);
          expect(lease.prepared.target).toBe(slowRoute.target);
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "fetches descriptor and returns unsupported blocked error when header upgrade fails with HTTP 426",
      () =>
        Effect.gen(function* () {
          const outdatedHostUrl = "https://outdated.example.test/";
          let descriptorFetches = 0;
          const client = HttpClient.make((request) => {
            if (request.url.includes("/.well-known/t3/environment")) {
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
            }
            return Effect.never;
          });
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepareConnect: (entry) =>
                    Effect.succeed({
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: outdatedHostUrl,
                        socketUrl: "wss://outdated.example.test/ws",
                        socketHeaders: { authorization: "DPoP token", dpop: "proof" },
                        httpAuthorization: {
                          _tag: "Dpop",
                          accessToken: "token",
                          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                        },
                        target: entry.target,
                      },
                      skipDescriptor: true,
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: () =>
                    Effect.fail(
                      new ConnectionTransientError({
                        reason: "transport",
                        detail: "HTTP 426 Upgrade Required",
                        httpStatus: 426,
                      }),
                    ),
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  rememberCheckedDescriptor: () => Effect.void,
                }),
                Layer.succeed(HttpClient.HttpClient, client),
              ),
            ),
          );

          const target = new RelayConnectionTarget({
            environmentId: environment.environmentId,
            label: "Outdated Host",
          });
          const failure = yield* driver
            .connect({ target, profile: Option.none(), enabled: true }, () => Effect.void)
            .pipe(Effect.scoped, Effect.flip);

          expect(descriptorFetches).toBe(1);
          expect(failure).toBeInstanceOf(ConnectionBlockedError);
          expect(failure).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "unsupported",
            serverUpdateRequired: true,
          });
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "still evicts a stale cached relay token after HTTP 426 when descriptor check reports a compatible host",
      () =>
        Effect.gen(function* () {
          const evicted: Array<string> = [];
          let connectCalls = 0;
          const client = HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  environmentId: environment.environmentId,
                  label: "Compatible Relay Host",
                  platform: { os: "darwin", arch: "arm64" },
                  serverVersion: "1.0.0",
                  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                  capabilities: { repositoryIdentity: true },
                }),
              ),
            ),
          );
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepareConnect: (entry) =>
                    Effect.succeed({
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: "https://relay.example.test/",
                        socketUrl: "wss://relay.example.test/ws",
                        socketHeaders: { authorization: "DPoP cached-token", dpop: "proof" },
                        httpAuthorization: {
                          _tag: "Dpop",
                          accessToken: connectCalls === 0 ? "stale-token" : "fresh-token",
                          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                        },
                        ...(connectCalls === 0 ? { fromCachedRelayToken: true as const } : {}),
                        target: entry.target,
                      },
                      skipDescriptor: true,
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: (prepared) => {
                    connectCalls += 1;
                    if (connectCalls === 1) {
                      return Effect.fail(
                        new ConnectionTransientError({
                          reason: "transport",
                          detail: "HTTP 426",
                          httpStatus: 426,
                        }),
                      );
                    }
                    return Effect.succeed({
                      initialConfig: Effect.succeed({
                        environment: {
                          environmentId: prepared.environmentId,
                          label: "Compatible Relay Host",
                          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                        },
                      }),
                      ready: Effect.void,
                      closed: Effect.never,
                    } as unknown as RpcSession.RpcSession);
                  },
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  rememberCheckedDescriptor: () => Effect.void,
                  renewDpopBeforeExpiry: () => Effect.never,
                  evictCachedDpopToken: (_environmentId, token) =>
                    Effect.sync(() => {
                      evicted.push(token);
                    }),
                }),
                Layer.succeed(HttpClient.HttpClient, client),
              ),
            ),
          );

          const target = new RelayConnectionTarget({
            environmentId: environment.environmentId,
            label: "Compatible Relay Host",
          });
          const lease = yield* driver
            .connect({ target, profile: Option.none(), enabled: true }, () => Effect.void)
            .pipe(Effect.scoped);

          expect(evicted).toEqual(["stale-token"]);
          expect(connectCalls).toBe(2);
          expect(lease.prepared.httpAuthorization).toMatchObject({ accessToken: "fresh-token" });
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "defers HeaderSocketValidated on speculative dials until commitValidatedLease is called",
      () =>
        Effect.gen(function* () {
          const validated: Array<string> = [];
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepareConnect: (entry) =>
                    Effect.succeed({
                      prepared: {
                        environmentId: entry.target.environmentId,
                        label: entry.target.label,
                        httpBaseUrl: "https://relay.example.test/",
                        socketUrl: "wss://relay.example.test/ws",
                        socketHeaders: { authorization: "DPoP token", dpop: "proof" },
                        httpAuthorization: {
                          _tag: "Dpop",
                          accessToken: "token",
                          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                        },
                        target: entry.target,
                      },
                      skipDescriptor: true,
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({
                  connect: (prepared) =>
                    Effect.succeed({
                      initialConfig: Effect.succeed({
                        environment: {
                          environmentId: prepared.environmentId,
                          label: "Relay Host",
                          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                        },
                      }),
                      ready: Effect.void,
                      closed: Effect.never,
                    } as unknown as RpcSession.RpcSession),
                }),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  rememberCheckedDescriptor: () => Effect.void,
                  renewDpopBeforeExpiry: () => Effect.never,
                }),
                Layer.succeed(RpcSession.HeaderSocketValidated, ({ socketUrl }) =>
                  Effect.sync(() => {
                    validated.push(socketUrl);
                  }),
                ),
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make(() => Effect.never),
                ),
              ),
            ),
          );

          const entry: ConnectionCatalogEntry = {
            target: new RelayConnectionTarget({
              environmentId: environment.environmentId,
              label: "Relay Host",
            }),
            profile: Option.none(),
            enabled: true,
          };

          const lease = yield* driver
            .connect(entry, () => Effect.void, { speculative: true })
            .pipe(Effect.scoped);
          expect(validated).toEqual([]);

          yield* driver.commitValidatedLease?.(lease) ?? Effect.void;
          expect(validated).toEqual([RpcSession.sessionSocketUrl(lease.prepared.socketUrl)]);
        }),
    );
  });
});
