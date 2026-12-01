import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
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

const HOST = "https://host.example.test";

const described = (prepared: PreparedConnection) => ({
  prepared,
  described: Effect.succeed(prepared),
});

/** Connects one route whose host refuses upgrade headers and takes tickets. */
const connectBehindHeaderStrippingHost = Effect.fn("TestDriver.connectBehindHeaderStrippingHost")(
  function* (tokens: ReadonlyArray<string>, ticketFailure?: ConnectionTransientError) {
    const refusing = new Set<string>();
    const opened: Array<PreparedConnection> = [];
    const driver = yield* ConnectionDriver.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ConnectionResolver.ConnectionResolver)({
            prepareConnect: (entry) =>
              Effect.suspend(() => {
                if (refusing.has(HOST) && ticketFailure !== undefined) {
                  return Effect.fail(ticketFailure);
                }
                const token = tokens[Math.min(opened.length, tokens.length - 1)]!;
                return Effect.succeed(
                  described({
                    environmentId: entry.target.environmentId,
                    label: entry.target.label,
                    httpBaseUrl: HOST,
                    socketUrl: "wss://host.example.test/ws",
                    ...(refusing.has(HOST)
                      ? {}
                      : { socketHeaders: { authorization: `Bearer ${token}` } }),
                    httpAuthorization: { _tag: "Bearer", token },
                    target: entry.target,
                  }),
                );
              }),
          }),
          Layer.mock(RpcSession.RpcSessionFactory)({
            connect: (prepared) =>
              Effect.sync(() => {
                opened.push(prepared);
                return {
                  ...({} as RpcSession.RpcSession),
                  ready:
                    prepared.socketHeaders === undefined
                      ? Effect.void
                      : Effect.fail(
                          new ConnectionTransientError({
                            reason: "transport",
                            detail: "Upgrade refused.",
                            httpStatus: 401,
                          }),
                        ),
                };
              }),
          }),
          Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
            setUpgradeHeadersRefused: (host, refused) =>
              Effect.sync(() => {
                if (refused) refusing.add(host);
                else refusing.delete(host);
              }),
          }),
          FetchHttpClient.layer,
          Layer.mock(TokenStore.RemoteDpopAccessTokenStore)({}),
        ),
      ),
    );
    const attempt = yield* driver
      .connect(
        { target: sshTarget("only"), profile: Option.none(), enabled: true },
        () => Effect.void,
      )
      .pipe(Effect.scoped, Effect.result);
    return { attempt, opened, refusing };
  },
);

describe("ConnectionDriver", () => {
  it.effect("ends an attempt whose descriptor fails after its socket started opening", () =>
    Effect.gen(function* () {
      const stages: Array<string> = [];
      let socketClosed = false;
      const mismatch = new ConnectionBlockedError({
        reason: "configuration",
        detail: "Another environment answered.",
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
                    httpBaseUrl: HOST,
                    socketUrl: "wss://host.example.test/ws",
                    socketHeaders: { authorization: "Bearer token" },
                    httpAuthorization: { _tag: "Bearer", token: "token" },
                    target: entry.target,
                  },
                  described: Effect.fail(mismatch),
                }),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    socketClosed = true;
                  }),
                ).pipe(Effect.as({ ...({} as RpcSession.RpcSession), ready: Effect.void })),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
            FetchHttpClient.layer,
            Layer.mock(TokenStore.RemoteDpopAccessTokenStore)({}),
          ),
        ),
      );

      const error = yield* driver
        .connect({ target: sshTarget("only"), profile: Option.none(), enabled: true }, (progress) =>
          Effect.sync(() => {
            stages.push(progress.stage);
          }),
        )
        .pipe(Effect.scoped, Effect.flip);

      expect(error).toBe(mismatch);
      expect(stages).not.toContain("synchronizing");
      expect(socketClosed).toBe(true);
    }),
  );

  it.effect("tells the platform about a header socket only once it passed validation", () =>
    Effect.gen(function* () {
      const validated: Array<string> = [];
      const ready = { ...({} as RpcSession.RpcSession), ready: Effect.void };
      const connectWith = (describedResult: "match" | "mismatch") =>
        ConnectionDriver.make.pipe(
          Effect.flatMap((driver) =>
            driver.connect(
              { target: sshTarget("only"), profile: Option.none(), enabled: true },
              () => Effect.void,
            ),
          ),
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ConnectionResolver.ConnectionResolver)({
                prepareConnect: (entry) => {
                  const prepared: PreparedConnection = {
                    environmentId: entry.target.environmentId,
                    label: entry.target.label,
                    httpBaseUrl: HOST,
                    socketUrl: "wss://host.example.test/ws",
                    socketHeaders: { authorization: "Bearer token" },
                    httpAuthorization: { _tag: "Bearer", token: "token" },
                    target: entry.target,
                  };
                  return Effect.succeed({
                    prepared,
                    described:
                      describedResult === "match"
                        ? Effect.succeed(prepared)
                        : Effect.fail(
                            new ConnectionBlockedError({ reason: "configuration", detail: "No." }),
                          ),
                  });
                },
              }),
              Layer.mock(RpcSession.RpcSessionFactory)({ connect: () => Effect.succeed(ready) }),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
              Layer.succeed(RpcSession.HeaderSocketValidated, ({ socketUrl }) =>
                Effect.sync(() => {
                  validated.push(socketUrl);
                }),
              ),
              FetchHttpClient.layer,
              Layer.mock(TokenStore.RemoteDpopAccessTokenStore)({}),
            ),
          ),
        );

      yield* Effect.exit(connectWith("mismatch"));
      expect(validated).toEqual([]);
      yield* connectWith("match");
      expect(validated).toEqual([RpcSession.sessionSocketUrl("wss://host.example.test/ws")]);
    }),
  );

  it.effect("retries a refused header upgrade with a ticket and keeps tickets for that host", () =>
    Effect.gen(function* () {
      const { attempt, opened, refusing } = yield* connectBehindHeaderStrippingHost(["token"]);
      const lease = Result.getOrThrow(attempt);

      expect(opened.map((prepared) => prepared.socketHeaders !== undefined)).toEqual([true, false]);
      expect(lease.prepared.socketHeaders).toBeUndefined();
      expect([...refusing]).toEqual([HOST]);
    }),
  );

  it.effect("goes back to header upgrades when the ticket retry renewed the credential", () =>
    Effect.gen(function* () {
      const { attempt, refusing } = yield* connectBehindHeaderStrippingHost(["revoked", "renewed"]);

      expect(Result.getOrThrow(attempt).prepared.httpAuthorization).toEqual({
        _tag: "Bearer",
        token: "renewed",
      });
      expect(refusing.size).toBe(0);
    }),
  );

  it.effect("goes back to header upgrades when the ticket retry fails", () =>
    Effect.gen(function* () {
      const unreachable = new ConnectionTransientError({
        reason: "network",
        detail: "The ticket request did not reach the host.",
      });
      const { attempt, refusing } = yield* connectBehindHeaderStrippingHost(["token"], unreachable);

      expect(Result.isFailure(attempt) ? attempt.failure : undefined).toBe(unreachable);
      expect(refusing.size).toBe(0);
    }),
  );

  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepareConnect: (entry) =>
                Effect.succeed(
                  described({
                    environmentId: entry.target.environmentId,
                    label: entry.target.label,
                    httpBaseUrl: "http://127.0.0.1:1",
                    socketUrl: "ws://127.0.0.1:1/ws",
                    httpAuthorization: null,
                    target: entry.target,
                  }),
                ),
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
            Layer.mock(TokenStore.RemoteDpopAccessTokenStore)({}),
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

  it.effect(
    "preserves priority across already-answered late routes and drains after a late failure",
    () =>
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
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("800 millis");

        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
          connection.prepared,
        );
        expect(attempted).toEqual(["relay", "first-late", "second-late"]);
      }),
  );

  describe("early dial of the last connected route", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const lan = new BearerConnectionTarget({ ...environment, connectionId: "lan" });
    const relay = new RelayConnectionTarget(environment);
    const ROUTES: ConnectionCatalogEntry = {
      target: lan,
      profile: Option.none(),
      enabled: true,
      alternateRoutes: [{ target: relay, profile: Option.none() }],
    };
    const leaseOver = (target: BearerConnectionTarget | RelayConnectionTarget) => ({
      prepared: { target } as PreparedConnection,
      session: {} as RpcSession.RpcSession,
    });
    const lanCheck = (millis: number, check: ConnectionDriver.RouteCheck) =>
      Effect.sleep(millis).pipe(Effect.as(check));

    it.effect("adopts the early route when no better route answered within the head start", () =>
      Effect.gen(function* () {
        const checked: Array<string> = [];
        const reported: Array<string> = [];
        const fiber = yield* ConnectionDriver.connectOverRoutes(
          ROUTES,
          (route) => {
            checked.push(route.target._tag);
            return lanCheck(2_500, "silent");
          },
          (route, reportProgress) =>
            route.target === relay
              ? reportProgress({ stage: "preparing" }).pipe(
                  Effect.andThen(Effect.sleep("300 millis")),
                  Effect.as(leaseOver(relay)),
                )
              : Effect.die("The silent LAN route must not be dialed."),
          {
            earlyRouteId: "relay",
            reportProgress: (progress) => Effect.sync(() => reported.push(progress.stage)),
          },
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("400 millis");
        // The LAN check may still answer in time, so the relay session stays unseen.
        expect(fiber.pollUnsafe()).toBeUndefined();
        expect(reported).toEqual([]);

        yield* TestClock.adjust("100 millis");
        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared.target : undefined).toBe(relay);
        expect(reported).toEqual(["preparing"]);
        // The early route reads its own descriptor, so its check is not forked.
        expect(checked).toEqual(["BearerConnectionTarget"]);
      }),
    );

    it.effect("adopts the early route as soon as every better route's check failed", () =>
      Effect.gen(function* () {
        const fiber = yield* ConnectionDriver.connectOverRoutes(
          ROUTES,
          () => lanCheck(50, "silent"),
          (route) =>
            route.target === relay
              ? Effect.sleep("200 millis").pipe(Effect.as(leaseOver(relay)))
              : Effect.die("The silent LAN route must not be dialed."),
          { earlyRouteId: "relay" },
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("200 millis");
        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared.target : undefined).toBe(relay);
      }),
    );

    it.effect("closes the early route when a better route answers within the head start", () =>
      Effect.gen(function* () {
        let relayClosed = false;
        const reported: Array<string> = [];
        const fiber = yield* ConnectionDriver.connectOverRoutes(
          ROUTES,
          () => lanCheck(100, "answered"),
          (route, reportProgress) =>
            route.target === relay
              ? Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    relayClosed = true;
                  }),
                ).pipe(
                  Effect.andThen(reportProgress({ stage: "preparing" })),
                  Effect.as(leaseOver(relay)),
                )
              : reportProgress({ stage: "opening", prepared: leaseOver(lan).prepared }).pipe(
                  Effect.andThen(Effect.sleep("50 millis")),
                  Effect.as(leaseOver(lan)),
                ),
          {
            earlyRouteId: "relay",
            reportProgress: (progress) => Effect.sync(() => reported.push(progress.stage)),
          },
        ).pipe(Effect.forkChild);

        yield* TestClock.adjust("150 millis");
        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared.target : undefined).toBe(lan);
        expect(relayClosed).toBe(true);
        expect(reported).toEqual(["opening"]);
      }),
    );

    it.effect("dials the early route once and keeps a refusal it met", () =>
      Effect.gen(function* () {
        const refusal = new ConnectionBlockedError({
          reason: "authentication",
          hop: "server",
          detail: "Session token revoked.",
        });
        const tailnet = new BearerConnectionTarget({ ...environment, connectionId: "tailnet" });
        const dialed: Array<string> = [];
        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            ...ROUTES,
            alternateRoutes: [
              { target: tailnet, profile: Option.none() },
              { target: relay, profile: Option.none() },
            ],
          },
          (route) => Effect.succeed(route.target === lan ? "silent" : "answered"),
          (route) => {
            dialed.push(route.target._tag === "RelayConnectionTarget" ? "relay" : "tailnet");
            return route.target === tailnet
              ? Effect.fail(refusal)
              : Effect.succeed(leaseOver(relay));
          },
          { earlyRouteId: "tailnet" },
        ).pipe(Effect.scoped);

        expect(lease.prepared.target).toBe(relay);
        expect(dialed).toEqual(["tailnet", "relay"]);
        expect(lease.refusedRouteIds).toEqual(["tailnet"]);
      }),
    );
    it.effect.each([
      { name: "dials the relay early with a cached token", expiresInMs: 600_000, early: true },
      {
        name: "waits for the checks without a usable relay token",
        expiresInMs: 30_000,
        early: false,
      },
    ])("$name", ({ expiresInMs, early }) =>
      Effect.gen(function* () {
        const prepared: Array<string> = [];
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ConnectionResolver.ConnectionResolver)({
                prepareConnect: (entry) =>
                  Effect.sync(() => {
                    prepared.push(entry.target._tag);
                  }).pipe(Effect.andThen(Effect.never)),
              }),
              Layer.mock(RpcSession.RpcSessionFactory)({}),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
              // No route check answers.
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.never),
              ),
              Layer.mock(TokenStore.RemoteDpopAccessTokenStore)({
                get: (environmentId) =>
                  Effect.succeedSome(
                    new TokenStore.RemoteDpopAccessToken({
                      environmentId,
                      label: "Host",
                      endpoint: {
                        httpBaseUrl: "https://relay.example.test/",
                        wsBaseUrl: "wss://relay.example.test/",
                        providerKind: "t3_relay",
                      },
                      accessToken: "cached",
                      expiresAtEpochMs: expiresInMs,
                      dpopThumbprint: "thumbprint",
                    }),
                  ),
              }),
            ),
          ),
        );
        yield* driver
          .connect(
            {
              target: lan,
              profile: Option.some(
                new BearerConnectionProfile({
                  ...environment,
                  connectionId: "lan",
                  httpBaseUrl: "http://192.168.1.10:3773/",
                  wsBaseUrl: "ws://192.168.1.10:3773/",
                }),
              ),
              enabled: true,
              alternateRoutes: [{ target: relay, profile: Option.none() }],
            },
            () => Effect.void,
            { lastRouteId: "relay" },
          )
          .pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("100 millis");
        expect(prepared).toEqual(early ? ["RelayConnectionTarget"] : []);
      }),
    );
  });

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
        // Dialing the relay early must not change which failure the attempt reports.
        for (const earlyRouteId of [undefined, "relay"]) {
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
            earlyRouteId === undefined ? {} : { earlyRouteId },
          ).pipe(Effect.scoped, Effect.flip);

          expect(error).toBe(expected);
        }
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
});
